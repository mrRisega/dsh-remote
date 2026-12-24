// LAN is a transport for the existing E2EE protocol only. The application
// authenticates this ephemeral server by a certificate digest from the account
// API. We never accept the account bearer, relay cookie or a pairing code.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, timingSafeEqual } from "node:crypto";
import { createServer } from "node:https";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { ENVELOPE_CONTENT_TYPE } from "../e2ee-client.mjs";

const MAX_BODY = 24 * 1024 * 1024;
const HTTP = /^\/api\/(?:session\/(?:list|page|events|fork|create|prompt|cancel|attachment|state|projections|selectModel)|directoryPicker\/list|workspaceFiles\/(?:list|search)|fileUploads\/upload|models\/catalog|permissionPresets\/(?:catalog|set)|commands\/(?:list|execute)|file|\$events\/result|dsh-remote\/(?:approval-context|file-attachment))$/;
const SOCKET = /^\/(?:_e2ee\/ctrl|api\/remote\.mux\?w=[a-fA-F0-9]{16}&e2ee=[a-fA-F0-9]{32})$/;
const ENVELOPE = /^v=2;s=[0-9a-f]{32};k=http$/i;

// Deliberately duplicated at the outer transport and decrypted request boundary.
// The file path remains inside the encrypted envelope.
export function allowedInner(path, request) {
  if (typeof request.path !== "string") return false;
  if (path === "/api/file") {
    if (request.method !== "GET" || !/^\/api\/file\?path=[^&#\s]+(?:&v=[^&#\s]+)?$/.test(request.path)) return false;
    return (new URLSearchParams(request.path.slice("/api/file?".length)).get("v") || "").length <= 1024;
  }
  return HTTP.test(path) && request.method === "POST" && request.path === path;
}

export function sealedFrame(frame) {
  switch (frame?.type) {
    case "http":
      return typeof frame.path === "string" && frame.method === "POST" && HTTP.test(frame.path) &&
        frame.headers?.["content-type"] === ENVELOPE_CONTENT_TYPE &&
        typeof frame.headers?.["x-dsh-e2ee"] === "string" &&
        ENVELOPE.test(frame.headers["x-dsh-e2ee"]) && frame.bodyBase64 === true;
    case "ws-open": return typeof frame.path === "string" && SOCKET.test(frame.path);
    case "ws-msg":
    case "ws-close":
    case "http-abort": return true;
    default: return false;
  }
}

export function privateIP(host) {
  return isIPv4(host) && /^(?:192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|10\.)/.test(host);
}

// Prefer physical interfaces for legacy phones. A LAN bridge may be the
// only interface with an IP. Keep container bridges and tunnels out.
export function lanAddresses(interfaces = networkInterfaces()) {
  const choices = [];
  for (const [name, rows] of Object.entries(interfaces)) {
    if (/^(?:utun|tun|tap|wg|docker|br-[0-9a-f]{12,}$|veth|vmnet|tailscale|zerotier|ppp|virtualbox|vpn|virbr|vboxnet|podman|cni|flannel|awdl|llw|anpi|hamachi|zt[a-z0-9]{6,}$)/i.test(name) ||
        /wireguard|openvpn|tailscale|zerotier|virtualbox|vmware|\bvpn\b/i.test(name)) continue;
    let alias = false;
    for (const row of rows || []) {
      if (row.internal || !privateIP(row.address) || !isIPv4(row.netmask) || row.netmask === "0.0.0.0") continue;
      const rank = /^(?:en|wl|eth|wifi|wi-fi|以太网)/i.test(name) ? 2 :
        /^(?:br(?:idge)?(?:[-0-9]|$)|网络桥|network bridge)/i.test(name) ? 1 : 0;
      choices.push({ host:row.address, mask:row.netmask, rank, alias });
      alias = true;
    }
  }
  return choices.sort((a,b) => Number(a.alias) - Number(b.alias) || b.rank - a.rank)
    .filter((item,i,all) => all.findIndex(other => other.host === item.host) === i).slice(0,4)
    .map(({host,mask,rank}) => ({host,mask,rank}));
}

export function lanAddress(interfaces) {
  return lanAddresses(interfaces)[0] || null;
}

// Only expand the source network filter. Host, device ticket, TLS pin and
// sealed application frames remain mandatory, including on WebSocket upgrade.
export function allowedLanPeer(ip, host, mask, routed = true) {
  if (host === "127.0.0.1") return ip === host;
  if (!privateIP(host) || !privateIP(ip) || ip === host || !isIPv4(mask) || mask === "0.0.0.0") return false;
  if (routed) return true;
  const bytes = host.split(".");
  const netmask = mask.split(".");
  return ip.split(".").every((x, i) => ((Number(x) ^ Number(bytes[i])) & Number(netmask[i])) === 0);
}

export function validTicket(token, deviceId, key, now = Date.now()) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{1,768}\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const [payload, mac] = token.split(".");
  const expected = createHmac("sha256", key).update(payload).digest("base64url");
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;
  try {
    const claim = JSON.parse(Buffer.from(payload, "base64url"));
    return claim.device_id === deviceId && typeof claim.jti === "string" && /^[a-f0-9]{8,128}$/i.test(claim.jti) &&
      Number.isSafeInteger(claim.exp) && claim.exp * 1000 > now && claim.exp * 1000 <= now + 135000;
  } catch { return false; }
}

// Node 20 can generate and sign a key pair, but has no X.509 builder. Encode
// only this fixed certificate template, with no dependency on a system OpenSSL
// executable (not normally available in the Windows desktop runtime).
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 128 ? [n] : n < 256 ? [0x81,n] : [0x82,n >>> 8,n & 255];
  return Buffer.concat([Buffer.from([tag,...length]),body]);
}
const seq = (...parts) => der(0x30, ...parts);
const hex = value => Buffer.from(value, "hex");

function identity(host) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const algorithm = hex("300a06082a8648ce3d040302");
  const name = seq(der(0x31, seq(hex("0603550403"), der(12, Buffer.from("DSH LAN")))));
  const now = Date.now();
  const time = ms => der(23, Buffer.from(new Date(ms).toISOString().replace(/\D/g, "").slice(2,14)+"Z"));
  const san = seq(hex("0603551d11"), der(4, seq(der(0x87, Buffer.from(host.split(".").map(Number))))));
  const tbs = seq(hex("a003020102"), der(2, Buffer.from([1]), randomBytes(15)), algorithm,
    name, seq(time(now - 3600000), time(now + 48 * 3600000)), name,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3,seq(san)));
  const raw = seq(tbs, algorithm, der(3, Buffer.from([0]), sign("sha256", tbs, privateKey)));
  return {
    cert: "-----BEGIN CERTIFICATE-----\n" + raw.toString("base64").match(/.{1,64}/g).join("\n") +
      "\n-----END CERTIFICATE-----\n",
    key: privateKey.export({ type:"pkcs8", format:"pem" }),
    digest: createHash("sha256").update(raw).digest("hex"),
  };
}

export async function serveLan({ host, mask, deviceId, dispatch, allowed, onActive, now = Date.now, routed = process.env.DSH_BRIDGE_LAN_ROUTED !== "0" }) {
  if ((!privateIP(host) && host !== "127.0.0.1") || !isIPv4(mask)) throw new Error("not a LAN interface");
  const { cert, key, digest } = identity(host);
  const secret = randomBytes(32);
  const prefix = "/remote/" + deviceId;
  const sockets = new Set();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY, perMessageDeflate: false });
  const server = createServer({
    key, cert, minVersion:"TLSv1.2", handshakeTimeout: 5000, headersTimeout: 6000,
    keepAliveTimeout: 15000, requestTimeout: 30000, maxHeaderSize: 4096,
  });
  let seq = 0, port, closed = false;
  const nextId = () => ++seq;
  let lastActive = null;
  const confirmed = new Set();
  function activeMs() {
    if (closed || !allowed() || lastActive === null) return null;
    for (const ws of confirmed) if (ws.readyState === WebSocket.OPEN) return 0;
    return Math.max(0, now() - lastActive);
  }
  function markActive(ws) {
    if (closed || !allowed() || (ws && ws.readyState !== WebSocket.OPEN)) return;
    const age = activeMs();
    lastActive = now();
    if (ws) confirmed.add(ws);
    if (age === null || age >= 45000) onActive?.();
  }
  server.maxConnections = 32;
  server.setTimeout(90000);
  server.on("connection", socket => {
    if (!allowedLanPeer(socket.remoteAddress, host, mask, routed)) return socket.destroy();
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  function authorized(req) {
    const h = req.headers;
    return !closed && allowed() && h.host === host + ":" + port &&
      !["cookie","origin","authorization","sec-fetch-site","x-forwarded-for","forwarded"].some(k => k in h) &&
      allowedLanPeer(req.socket.remoteAddress,host,mask,routed) && validTicket(h["x-dsh-lan"],deviceId,secret,now());
  }
  function respond(res, code) {
    if (!res.writableEnded) res.writeHead(code, { "cache-control": "no-store", "connection":"close" }).end();
  }
  server.on("checkContinue", (_req,res) => respond(res,417));
  server.on("request", async (req, res) => {
    if (!authorized(req)) return respond(res,403);
    if (req.method === "GET" && req.url === "/_lan/ping") return respond(res,200);
    const path = req.url.startsWith(prefix + "/") ? req.url.slice(prefix.length) : "";
    const headers = { "content-type":req.headers["content-type"], "x-dsh-e2ee":req.headers["x-dsh-e2ee"] };
    const frame = { type:"http", path, method:req.method, headers, bodyBase64:true };
    if (!sealedFrame(frame)) return respond(res,404);
    const size = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BODY) return respond(res,413);
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
      if (res.destroyed || !authorized(req)) return respond(res,403);
      const id = nextId();
      frame.id = id;
      frame.body = Buffer.concat(chunks).toString("base64");
      res.once("close", () => {
        if (!res.writableEnded) dispatch(() => false, { type:"http-abort", id });
      });
      const send = (reply, meta) => {
        if (res.destroyed || res.writableEnded || !allowed()) return false;
        const data = Buffer.from(reply.body || "", reply.bodyBase64 ? "base64" : "utf8");
        res.writeHead(reply.status, { ...reply.headers, "content-length":data.length, "cache-control":"no-store" });
        if (meta?.lanSuccess) res.once("finish", () => markActive());
        res.end(data);
        return true;
      };
      send.lan = true;
      await dispatch(send, frame);
      if (!res.writableEnded) respond(res,502);
    } catch { if (!res.destroyed) respond(res,502); }
  });

  server.on("upgrade", (req, socket, head) => {
    const path = req.url.startsWith(prefix + "/") ? req.url.slice(prefix.length) : "";
    if (!authorized(req) || !SOCKET.test(path) || req.method !== "GET") {
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const id = nextId();
      const expiry = setTimeout(() => ws.close(1008, "renew"), 300000);
      expiry.unref();
      let generation = 0;
      const send = (reply, meta) => {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 16*1024*1024 || !allowed()) {
          ws.terminate();
          return false;
        }
        if (reply.type === "ws-open" && !reply.ok) ws.close(1008,"rejected");
        if (reply.type === "ws-msg") {
          const current = generation;
          ws.send(reply.binary ? Buffer.from(reply.data, "base64") : reply.data, error => {
            if (!error && meta?.lanSuccess && current === generation) markActive(ws);
          });
        }
        if (reply.type === "ws-close") ws.close(1000);
        return true;
      };
      send.lan = path.startsWith("/api/remote.mux?");
      send.unconfirm = () => { generation++; confirmed.delete(ws); };
      const deliver = frame => Promise.resolve(dispatch(send,{...frame,id})).catch(() => ws.terminate());
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        confirmed.delete(ws);
        clearTimeout(expiry);
        deliver({ type:"ws-close",code:1000 });
      });
      ws.on("message", (data,binary) => {
        if (binary || !allowed()) return ws.terminate();
        deliver({ type:"ws-msg",data:data.toString("utf8"),binary:false });
      });
      deliver({ type:"ws-open",path,headers:{} });
    });
  });
  await new Promise((resolve,reject) => {
    server.once("error",reject);
    server.listen(0, host, resolve);
  });
  port = server.address().port;
  function close() {
    if (closed) return;
    closed = true;
    confirmed.clear();
    secret.fill(0);
    server.close();
    for (const ws of wss.clients) ws.terminate();
    for (const socket of sockets) socket.destroy();
    wss.close();
    dispatch.close?.();
  }
  server.on("error",close);
  return { details: { host, port, cert_sha256:digest, secret:secret.toString("base64url") },
    mask, activeMs, started:now(), get closed() { return closed; }, close };
}

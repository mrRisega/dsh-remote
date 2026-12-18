// Optional transports. The original NAS connection owns login and pairing.
// Neither an unavailable mesh endpoint nor a cloud disconnect can reset it.
import WebSocket from "ws";
import { lanAddress, serveLan } from "./mesh-lan.mjs";

const API = /^https:\/\/(?:dsh\.ruichengai\.com|n\.risegao\.cn):13443\/relay-api$/;
const BRIDGE = /^wss:\/\/(?:dsh\.ruichengai\.com|n\.risegao\.cn):13443\/_bridge$/;
const EDGE = "wss://www.ruichengai.com/_bridge";

export function meshSupported({ apiBase, endpoint, encrypted, env = process.env }) {
  return encrypted && !env.DSH_BRIDGE_LOCAL_KEY && env.DSH_BRIDGE_MESH !== "0" &&
    API.test(apiBase) && BRIDGE.test(endpoint);
}

export function startMesh({
  deviceId, apiBase, tokenProvider, caps, createScope, makeSender, receive,
  fetchImpl = globalThis.fetch, dial = (url, options) => new WebSocket(url, options),
  address = lanAddress, listen = serveLan, lanEnabled = process.env.DSH_BRIDGE_LAN !== "0",
  now = Date.now, heartbeatMs = 45000, leaseMs = 120000, changedMs = 1000,
}) {
  if (!API.test(apiBase)) throw new Error("unexpected mesh endpoint");
  let stopped = false, lan = null, edge = null, retry = 0, leaseUntil = 0;
  let timer, leaseTimer, pending = false, busy = false;
  let nextDial = 0;
  const active = () => !stopped && now() < leaseUntil;
  const online = () => edge?.registered === true;
  const schedule = ms => {
    if (stopped) return;
    if (busy) { pending = true; return; }
    clearTimeout(timer);
    timer = setTimeout(publish, ms);
    timer.unref();
  };
  function revoke() {
    leaseUntil = 0;
    clearTimeout(leaseTimer);
    lan?.close();
    lan = null;
    edge?.stop();
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    revoke();
  }

  function connect(grant) {
    const ws = dial(EDGE, { followRedirects:false, handshakeTimeout:10000, maxPayload:36*1024*1024 });
    const dispatch = createScope();
    const sender = makeSender({
      rawSend: raw => { if (ws.readyState === WebSocket.OPEN && active()) ws.send(raw); },
      bufferedAmount: () => ws.bufferedAmount,
    });
    const send = Object.assign(sender.send, { stats:sender.stats, drop:sender.drop });
    let lastPong = now();
    let watchdog;
    const state = edge = { registered:false, stop:() => {
      if (edge !== state) return;
      edge = null;
      clearInterval(watchdog);
      sender.close();
      dispatch.close();
      ws.terminate();
    }};
    const incoming = receive(frame => {
      if (edge !== state || !active()) return;
      if (frame?.type === "tunnel-register-ok") {
        if (state.registered) return;
        state.registered = true;
        retry = 0;
        schedule(changedMs);
      } else if (frame?.type === "tunnel-register-err") {
        ws.terminate();
      } else if (state.registered) {
        dispatch(send, frame).catch(() => ws.terminate());
      }
    });
    ws.once("open", () => {
      if (edge !== state || !active() || now() >= grant.expires_at) return ws.terminate();
      ws.send(JSON.stringify({
        type:"tunnel-register", deviceId, name:"dsh-bridge", token:grant.token, caps,
      }));
    });
    ws.on("message", data => {
      try { incoming(data); } catch { ws.terminate(); }
    });
    ws.on("pong", () => { lastPong = now(); });
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      if (edge !== state) return;
      const wasOnline = state.registered;
      state.stop();
      const delay = Math.min(30000, 1000 * 2 ** Math.min(++retry, 5)) + Math.floor(Math.random()*1000);
      nextDial = now() + delay;
      schedule(wasOnline ? changedMs : delay);
    });
    watchdog = setInterval(() => {
      if (!state.registered || !active() || now() - lastPong >= 40000) return ws.terminate();
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 15000);
    watchdog.unref();
  }

  async function publish() {
    if (stopped || busy) return;
    busy = true;
    let next = heartbeatMs;
    try {
      const token = await tokenProvider();
      if (stopped || !token) return revoke();
      const candidate = lanEnabled ? address() : null;
      if (lan && (lan.closed || lan.details.host !== candidate?.host || lan.mask !== candidate?.mask ||
          now() - lan.started >= 86400000)) {
        lan.close();
        lan = null;
      }
      const res = await fetchImpl(apiBase + "/api/mesh/publish", {
        method:"POST", redirect:"error", signal:AbortSignal.timeout(8000),
        headers:{ "content-type":"application/json", authorization:"Bearer " + token },
        body:JSON.stringify({ device_id:deviceId, lan:lan?.details ?? null, cloud_online:online(),
          lan_active_ms:active() ? lan?.activeMs?.() ?? null : null }),
      });
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500 && res.status !== 429) revoke();
        return;
      }
      const info = await res.json();
      if (stopped || info?.ok !== true) return revoke();
      clearTimeout(leaseTimer);
      leaseUntil = now() + leaseMs;
      leaseTimer = setTimeout(revoke, leaseMs);
      leaseTimer.unref();
      if (info.lan_enabled !== true || !candidate) {
        lan?.close();
        lan = null;
      }

      // The device bearer never leaves the account API. No redirects, arbitrary
      // hosts or server-supplied headers, even if a malformed grant is returned.
      const grant = info.cloud;
      if (grant?.url !== EDGE || !Number.isSafeInteger(grant.expires_at) || grant.expires_at <= now() ||
          typeof grant.token !== "string" || grant.token === token ||
          !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(grant.token)) {
        edge?.stop();
      } else if (!edge) {
        if (now() < nextDial) next = Math.min(next, nextDial - now());
        else connect(grant);
      }

      if (info.lan_enabled === true && candidate && !lan) {
        const endpoint = await listen({
          ...candidate, deviceId, dispatch:createScope(), allowed:active, now,
          onActive:() => schedule(changedMs),
        });
        if (!active()) return endpoint.close();
        lan = endpoint;
        pending = true;
      }
    } catch {
      // No tokens, addresses, transport URLs or server messages in logs.
      if (!active()) revoke();
    } finally {
      busy = false;
      schedule(pending ? changedMs : next);
      pending = false;
    }
  }
  void publish();
  return { stop };
}

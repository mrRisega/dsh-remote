import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { request } from "node:https";
import { connect } from "node:tls";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket, WebSocketServer } from "ws";
import { meshSupported, startMesh } from "../src/mesh.mjs";
import { allowedInner, allowedLanPeer, lanAddresses, lanAddress, sealedFrame, serveLan, validTicket } from "../src/mesh-lan.mjs";
import {
  E2eeService, E2eeSession, envelopeRequestHeaders, randomB64, newSessId, deriveShk,
  decodeHttpResponsePlain,
} from "../e2ee-client.mjs";

const deviceId = "dev-test";
const apiBase = "https://dsh.ruichengai.com:13443/relay-api";
const endpoint = "wss://dsh.ruichengai.com:13443/_bridge";
const edgeURL = "wss://www.ruichengai.com/_bridge";
const loopback = { host:"127.0.0.1", mask:"255.0.0.0" };
const ticket = (key, claims = {}) => {
  const data = Buffer.from(JSON.stringify({
    device_id:deviceId, exp:Math.floor(Date.now()/1000) + 120, jti:"f123456789", ...claims,
  })).toString("base64url");
  return data + "." + createHmac("sha256", key).update(data).digest("base64url");
};
async function waitFor(fn) {
  for (let i=0; i<300; i++) {
    if (fn()) return;
    await delay(10);
  }
  assert.fail("condition not reached");
}

test("mesh respects configuration, private IPv4 selection and short-lived device tickets", () => {
  const opts = { apiBase, endpoint, encrypted:true, env:{} };
  assert.equal(meshSupported(opts), true);
  for (const change of [
    { apiBase:"https://other.example/relay-api" }, { endpoint:"wss://localhost/_bridge" },
    { env:{ DSH_BRIDGE_LOCAL_KEY:"local" } }, { env:{ DSH_BRIDGE_MESH:"0" } }, { encrypted:false },
  ]) assert.equal(meshSupported({ ...opts,...change }), false);
  const nic = address => [{ address, netmask:"255.255.255.0" }];
  const candidates = { docker0:nic("172.17.0.1"), utun1:nic("10.0.0.1"), en0:nic("8.8.8.8") };
  assert.equal(lanAddress(candidates), null);
  assert.equal(lanAddress({ ...candidates, en1:nic("192.168.1.2") }).host,"192.168.1.2");
  const key = randomBytes(32);
  const original = ticket(key);
  assert.ok(validTicket(original, deviceId, key));
  assert.ok(!validTicket(original, "other", key));
  assert.ok(!validTicket(original + "x", deviceId, key));
  assert.ok(!validTicket(ticket(key, { exp:1 }),deviceId,key));
  assert.ok(!validTicket(ticket(key, { exp:Math.floor(Date.now()/1000)+3600 }),deviceId,key));
  const rpc = "/api/workspaceFiles/search";
  assert.ok(allowedInner(rpc, { method:"POST",path:rpc }));
  const file = path => allowedInner("/api/file", { method:"GET",path });
  assert.ok(file("/api/file?path=%2Ftmp%2Ffile&v=a%2B1"));
  assert.ok(!file("/api/file?path=x&path=y"));
  assert.ok(!file("/api/file?path=x&v="+"a".repeat(1025)));
  const path = "/api/remote.mux?w=" + "a".repeat(16) + "&e2ee=" + "b".repeat(32);
  assert.ok(sealedFrame({ type:"ws-open", path }));
  for (const bad of [path.toUpperCase(),path.replace("&e2ee","&E2EE"),"/api/remote.mux","/_e2ee/pair-v1"])
    assert.ok(!sealedFrame({ type:"ws-open", path:bad }));
});

async function bridgeForTest(t, upstream) {
  const dir = mkdtempSync(join(tmpdir(),"dsh-test-mesh-"));
  const saved = { ...process.env };
  const env = {
    DSH_HOME:dir, DSH_BRIDGE_CONFIG:join(dir,"bridge.json"),
    DSH_BRIDGE_UPSTREAM:upstream || "http://127.0.0.1:1", DSH_BRIDGE_DEVICE_ID:deviceId,
  };
  Object.assign(process.env,env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
    rmSync(dir,{ recursive:true,force:true });
  });
  const bridge = await import("../dsh-bridge.mjs?test=" + randomB64(12));
  const service = bridge.__setE2eeForTest(new E2eeService({ enabled:true,mk:randomBytes(32),salt:randomB64(16) }));
  return { bridge, service, dir };
}

test("LAN pinned HTTPS/WSS serves sealed frames only; same verified session can move to another tunnel", async t => {
  const content = Buffer.from([255,127,0,45,24,57]);
  const digest = createHash("sha256").update(content).digest("hex");
  const block = { attachmentId:"sha256:"+digest, bytes:content.length };
  const requested = [];
  const upstream = createServer(async (req,res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const rpc = JSON.parse(Buffer.concat(parts));
    if (req.url === "/api/session/list") {
      return res.end(JSON.stringify({ type:"server-response", result:{ ok:false,error:{ code:"denied" } } }));
    }
    requested.push({ url:req.url,rpc });
    const records = rpc.payload.args.request.address.sessionId === "s1" ? [{
      type:"event", event:{ seq:4, type:"user/message", data:{ content:[{ type:"file", attachment:block }] } },
    }] : [];
    res.end(JSON.stringify({ type:"server-response", rpcId:rpc.rpcId, result:{ ok:true,value:{ records } } }));
  });
  upstream.listen(0,loopback.host);
  await once(upstream,"listening");
  t.after(() => upstream.close());
  const { bridge,service,dir } = await bridgeForTest(t,"http://127.0.0.1:" + upstream.address().port);
  const objectDir = join(dir,"attachments","v1","file-objects",digest.slice(0,2));
  mkdirSync(objectDir,{ recursive:true });
  writeFileSync(join(objectDir,digest),content);
  const reported = [];
  let allowed = true, lan, clock = Date.now();
  const mesh = startMesh({
    deviceId,apiBase,tokenProvider:() => "device.token",now:() => clock,
    createScope:bridge.createFrameScope, address:() => loopback, changedMs:5, lanEnabled:true,
    listen:async opts => {
      lan = await serveLan({ ...opts,allowed:() => allowed && opts.allowed() });
      return lan;
    },
    fetchImpl:async (url,init) => {
      reported.push(JSON.parse(init.body).lan_active_ms);
      return { ok:true,json:async () => ({ ok:true,lan_enabled:allowed,cloud:null }) };
    },
  });
  t.after(mesh.stop);
  await waitFor(() => reported.length >= 2);
  assert.deepEqual(reported,[null,null]);
  const { host,port,secret,cert_sha256 } = lan.details;
  // Inspect the public cert without sending any request or credentials, then
  // verify its pin and trust only that cert for every authenticated connection.
  const probe = connect({ host,port,rejectUnauthorized:false });
  await once(probe,"secureConnect");
  const cert = new X509Certificate(probe.getPeerCertificate().raw);
  probe.end();
  assert.equal(createHash("sha256").update(cert.raw).digest("hex"),cert_sha256);
  assert.equal(cert.checkIP(host),host);
  const ca = cert.toString();
  const proof = { "x-dsh-lan":ticket(Buffer.from(secret,"base64url")) };
  const send = (path,headers,body) => new Promise((resolve,reject) => {
    const req = request({ host,port,ca,path,headers,method:body ? "POST":"GET" },async res => {
      const parts = [];
      for await (const part of res) parts.push(part);
      resolve({ status:res.statusCode, body:Buffer.concat(parts).toString(), headers:res.headers });
    });
    req.on("error",reject);
    req.end(body);
  });
  const prefix = "/remote/" + deviceId;
  assert.equal((await send("/_lan/ping",proof)).status,200);
  assert.equal((await send("/_lan/ping",{})).status,403);
  assert.equal((await send("/_lan/ping",{ ...proof,authorization:"Bearer test" })).status,403);
  assert.equal((await send("/_lan/ping",{ ...proof,origin:"https://example.com" })).status,403);
  assert.equal((await send(prefix + "/api/session/list",proof,"{}")).status,404);
  assert.equal((await send(prefix + "/_e2ee/pair-v1",proof,"{}")).status,404);
  const ctrl = new WebSocket(`wss://${host}:${port}${prefix}/_e2ee/ctrl`,{ ca, headers:proof });
  t.after(() => ctrl.terminate());
  await once(ctrl,"open");
  async function exchange(frame) {
    ctrl.send(JSON.stringify(frame));
    const [data] = await once(ctrl,"message");
    return JSON.parse(data);
  }
  const a = randomB64(32), sessId = newSessId();
  const ack = await exchange({ type:"e2ee-hello",role:"phone",v:2,s:sessId,a,salt:service.salt });
  assert.equal(ack.type,"e2ee-hello-ack");
  const client = new E2eeSession({ sessId,...deriveShk(service.mk,a,ack.b) });
  const sealed = client.seal({ kind:"ctrl",dir:"p2b",counter:0,data:JSON.stringify({ p:"dsh-e2ee-probe-v1" }) });
  const reply = await exchange(sealed);
  assert.equal(reply.k,"ctrl");
  assert.ok(service.sessionOf(sessId).verified);
  const path = "/api/dsh-remote/file-attachment";
  function wrap(sessionId,inner=path) {
    return client.seal({ kind:"http",dir:"p2b",counter:0,
      data:JSON.stringify({ m:"POST",p:inner,h:{ "x-dsh-e2ee-want":"bin" },
        b:Buffer.from(JSON.stringify({ ...block,sessionId,seq:4 })).toString("base64") }) });
  }
  const headers = envelopeRequestHeaders(sessId);
  const open = (req,body) => decodeHttpResponsePlain(client.open({
    kind:"http-resp",dir:"b2p",counter:0,env:JSON.parse(body),reqNonceB64:req.n,
  }).data);
  const rpc = "/api/session/list";
  const deniedRpc = await send(prefix+rpc,{ ...proof,...headers },JSON.stringify(wrap("s1",rpc)));
  assert.equal(deniedRpc.status,200,"DSH reports authorization errors inside a successful envelope");
  assert.equal(lan.activeMs(),null,"ping, handshake, key probe and failed RPC do not qualify");
  const good = wrap("s1");
  const success = await send(prefix+path,{ ...proof,...headers },JSON.stringify(good));
  assert.equal(success.status,200);
  assert.deepEqual(open(good,success.body).bodyBuffer,content);
  assert.equal(requested[0].url,"/api/session/page");
  assert.equal(requested[0].rpc.payload.args.request.throughSeq,4);
  await waitFor(() => reported.includes(0));
  clock += 1200;
  assert.equal((await send(prefix+path,{ ...proof,...headers },JSON.stringify(good))).status,502);
  assert.equal(lan.activeMs(),1200,"replaying a sealed request must not renew activity");
  const wrong = wrap("s1","/api/session/prompt");
  assert.equal((await send(prefix+path,{ ...proof,...headers },JSON.stringify(wrong))).status,502);
  assert.equal(requested.length,1);
  const upstreamWs = new WebSocketServer({ server:upstream });
  t.after(() => upstreamWs.close());
  upstreamWs.on("connection",ws => ws.on("message", raw => {
    const { streamId,endpoint } = JSON.parse(raw);
    ws.send(JSON.stringify({ type:endpoint === "denied" ? "error" : "item",streamId,value:{ type:"ready" } }));
  }));
  const label = "/api/remote.mux?w=1234567890abcdef";
  const connectMux = async () => {
    const mux = new WebSocket(`wss://${host}:${port}${prefix}${label}&e2ee=${sessId}`,{ ca,headers:proof });
    t.after(() => mux.terminate());
    await once(mux,"open");
    return mux;
  };
  const subscribe = (counter,endpoint) => JSON.stringify(client.seal({
    kind:"w",dir:"p2b",counter,wsLabel:label,
    data:JSON.stringify({ type:"open",endpoint,streamId:"s1",payload:{args:{}} }),
  }));
  const mux = await connectMux();
  mux.send(subscribe(0,"denied"));
  await once(mux,"message");
  assert.equal(lan.activeMs(),1200,"a mux error or socket upgrade is not a successful subscription");
  const valid = subscribe(1,"$events");
  mux.send(valid);
  await once(mux,"message");
  clock += 10000;
  assert.equal(lan.activeMs(),0,"a confirmed live mux stream remains active");
  mux.close();
  await once(mux,"close");
  await waitFor(() => lan.activeMs() === 10000);
  const duplicate = await connectMux();
  duplicate.send(valid);
  await once(duplicate,"close");
  assert.equal(lan.activeMs(),10000,"cross-socket replay does not reactivate the subscription");
  assert.deepEqual(reported,[null,null,0],"first business event publishes early, later bursts are coalesced");
  allowed = false;
  assert.equal(lan.activeMs(),null);
  assert.equal((await send("/_lan/ping",proof)).status,403);
  lan.close();

  const viaNAS = bridge.createFrameScope(false);
  const viaCloud = bridge.createFrameScope();
  t.after(viaNAS.close);
  t.after(viaCloud.close);
  const replies = [];
  const receive = frame => { replies.push(frame); return true; };
  const same = { id:17,type:"ws-open",path:"/_e2ee/ctrl" };
  await viaNAS(receive,same);
  await viaCloud(receive,same);
  viaNAS.close();
  await viaCloud(receive,{ id:17,type:"ws-msg",data:"not-json" });
  assert.equal(replies.at(-1).type,"ws-msg");
  assert.equal(replies.at(-1).id,17);
  const denied = wrap("not-this-session");
  const frame = env => ({ type:"http",id:18,path,method:"POST",headers,bodyBase64:true,
    body:Buffer.from(JSON.stringify(env)).toString("base64") });
  await viaCloud(receive,frame(denied));
  assert.equal(open(denied,replies.at(-1).body).status,404);
  await viaCloud(receive,frame(good));
  assert.equal(replies.at(-1).headers["x-dsh-e2ee-error"],"replay");
  await viaCloud(receive,{ type:"http",id:19,path:"/_e2ee/pair-v1",method:"POST" });
  assert.equal(replies.at(-1).status,403);
  assert.equal(requested.length,2);
});

test("edge registration, grant refresh, revocation and lease expiry never involve the primary tunnel", async t => {
  const { bridge } = await bridgeForTest(t);
  const wss = new WebSocketServer({ host:loopback.host,port:0 });
  await once(wss,"listening");
  const registrations = [], calls = [], messages = [], dials = [];
  let edge;
  wss.on("connection", (ws,req) => {
    edge = ws;
    ws.on("error",() => {});
    ws.on("message", raw => {
      const msg = JSON.parse(raw);
      if (msg.type === "tunnel-register") {
        registrations.push({ msg, headers:req.headers });
        ws.send(JSON.stringify({ type:"tunnel-register-ok" }));
        ws.send(JSON.stringify({ type:"http",method:"POST",id:"4",path:"/_e2ee/pair-v1" }));
        ws.send(JSON.stringify({ type:"ws-open",id:"5",path:"/_e2ee/ctrl" }));
      } else messages.push(msg);
    });
  });
  const deviceToken = "device.token.only";
  let tick = 0, lanEnabled = false, mode = "ok";
  const closed = [];
  const mesh = startMesh({
    deviceId,apiBase, caps:["e2ee-v2"], tokenProvider:() => deviceToken,
    makeSender:bridge.makePrioritySender,createScope:bridge.createFrameScope,
    receive:bridge.createTunnelFrameDispatcher,
    heartbeatMs:30, leaseMs:230, changedMs:5, lanEnabled:true, address:() => loopback,
    listen:async options => {
      const details = { host:options.host,port:7230,secret:"sample" };
      return { details,mask:options.mask,started:Date.now(),close() {
        closed.push(details);
        options.dispatch.close();
      }};
    },
    fetchImpl:async (url,init) => {
      const payload = JSON.parse(init.body);
      calls.push({ url,init,payload });
      if (mode === "offline") throw new Error("offline");
      if (mode === "logout") return { status:401,ok:false };
      const grant = {
        url:mode === "other" ? "wss://example.org/_bridge" : edgeURL,
        token:mode === "reuse" ? deviceToken : "cloud.grant." + ++tick,
        expires_at:Date.now()+5000,
      };
      return { ok:true,json:async () => ({ ok:true,lan_enabled:lanEnabled,cloud:grant }) };
    },
    dial:(url,options) => {
      dials.push({ url,options });
      return new WebSocket("ws://127.0.0.1:" + wss.address().port,options);
    },
  });
  t.after(() => {
    mesh.stop();
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
  await waitFor(() => calls.some(c => c.payload.cloud_online) && messages.length >= 2);
  assert.equal(calls[0].url,apiBase+"/api/mesh/publish");
  assert.equal(calls[0].init.redirect,"error");
  assert.equal(calls[0].init.headers.authorization,"Bearer "+deviceToken);
  assert.deepEqual(calls[0].payload,{ device_id:deviceId,lan:null,cloud_online:false,lan_active_ms:null });
  assert.equal(dials[0].url,edgeURL);
  assert.equal(dials[0].options.followRedirects,false);
  assert.equal(registrations.length,1);
  assert.equal(registrations[0].msg.token,"cloud.grant.1");
  assert.equal(registrations[0].msg.deviceId,deviceId);
  assert.equal(JSON.stringify({ registrations,messages,dials }).includes(deviceToken),false);
  assert.ok(messages.some(m => m.id === "4" && m.status === 403));
  assert.ok(messages.some(m => m.id === "5" && m.ok));
  lanEnabled = true;
  await waitFor(() => calls.some(c => c.payload.lan?.port === 7230));
  assert.equal(registrations.length,1,"new registration tokens must not interrupt a healthy tunnel");
  lanEnabled = false;
  await waitFor(() => closed.length === 1);
  assert.equal(edge.readyState,WebSocket.OPEN);
  mode = "other";
  await waitFor(() => edge.readyState === WebSocket.CLOSED);
  mode = "reuse";
  await delay(70);
  assert.equal(dials.length,1,"arbitrary hosts and device bearer reuse must be rejected");
  lanEnabled = true;
  mode = "ok";
  await waitFor(() => registrations.length === 2);
  mode = "offline";
  await delay(70);
  assert.equal(edge.readyState,WebSocket.OPEN);
  await waitFor(() => closed.length === 2 && edge.readyState === WebSocket.CLOSED);
  mode = "ok";
  await waitFor(() => registrations.length === 3);
  mode = "logout";
  await waitFor(() => closed.length === 3 && edge.readyState === WebSocket.CLOSED);
  mesh.stop();
  const count = calls.length;
  await delay(70);
  assert.equal(calls.length,count);
});

test("routed LAN includes real bridges, deduplicates, bounds NICs and rejects non-private peers", () => {
  const nic = address => [{address,netmask:"255.255.255.0"}];
  const all = lanAddresses({
    bridge0:nic("192.168.3.1"), "br-lan":nic("192.168.4.1"), "br-123456789abc":nic("172.18.0.1"),
    eth0:nic("192.168.1.8"), wlan0:nic("10.0.0.2"), en2:nic("10.0.0.2"),
    utun0:nic("10.3.0.1"), docker0:nic("172.17.0.1"), "WireGuard Tunnel":nic("10.2.0.1"),
    vmnet8:nic("172.22.1.1"), br0:nic("10.9.8.7"), vEthernet:nic("10.11.2.3"),
  });
  assert.deepEqual(all.map(x => x.host),["192.168.1.8","10.0.0.2","192.168.3.1","192.168.4.1"]);
  assert.equal(lanAddress({br0:nic("10.1.2.3")}).host,"10.1.2.3");
  const aliases = lanAddresses({
    eth0:["10.0.0.2","10.0.0.3","10.0.0.4","10.0.0.5"].flatMap(nic),bridge0:nic("192.168.1.1")
  });
  assert.equal(aliases[1].host,"192.168.1.1");
  const check = (source,routed) => allowedLanPeer(source,all[0].host,all[0].mask,routed);
  for (const ip of ["10.2.3.4","172.16.15.1","192.168.4.8"]) {
    assert.ok(check(ip,true));
    assert.ok(!check(ip,false));
  }
  assert.ok(check("192.168.1.21",false));
  for (const ip of ["192.168.1.8","127.0.0.1","8.8.8.8","169.254.0.1","100.64.1.1","::1","::ffff:10.0.0.2",undefined])
    assert.equal(check(ip,true),false);
  assert.equal(allowedLanPeer("10.1.2.3","127.0.0.1","255.0.0.0"),false);
});

test("independent listeners survive one bind failure, address changes and revoke together", async t => {
  const calls = [], closed = [], failed = [];
  let enabled = true;
  const nic = host => ({ host, mask:"255.255.255.0" });
  let choices = ["10.0.0.6","10.0.1.6","192.168.1.25"].map(nic);
  const mesh = startMesh({
    deviceId,apiBase,tokenProvider:() => "device.token",heartbeatMs:30,changedMs:4,lanEnabled:true,
    address:() => choices, createScope:() => ({close:() => failed.push(true)}),
    listen:async ({host,mask}) => {
      if (host === "10.0.0.6") throw Error("adapter removed");
      return {details:{host},mask,started:Date.now(),close:() => closed.push(host),
        activeMs:() => host === "192.168.1.25" ? 50 : 200};
    },
    fetchImpl:async (_,init) => {
      calls.push(JSON.parse(init.body));
      return {ok:true,json:async () => ({ok:true,lan_enabled:enabled})};
    },
  });
  t.after(mesh.stop);
  await waitFor(() => calls.some(c => c.lan_alternates));
  const multi = calls.find(c => c.lan_alternates);
  assert.equal(multi.lan.host,"10.0.1.6");
  assert.deepEqual(multi.lan_alternates,[{host:"192.168.1.25"}]);
  assert.equal(multi.lan_active_ms,50);
  assert.ok(failed.length);
  choices = [choices[2]];
  await waitFor(() => calls.some(c => c.lan?.host === "192.168.1.25" && !c.lan_alternates));
  assert.deepEqual(closed,["10.0.1.6"]);
  enabled = false;
  await waitFor(() => closed.length === 2);
  assert.deepEqual(closed,["10.0.1.6","192.168.1.25"]);
});

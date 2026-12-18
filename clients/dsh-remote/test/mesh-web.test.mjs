import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { E2eeSession, newSessId, encodeHttpResponsePlain } from "../e2ee-client.mjs";
import { loadShimCore } from "./lib-e2ee-shim.mjs";

const shim = await loadShimCore();
const origin = "https://dsh.ruichengai.com:13443";
const deviceId = "dev-test";
const cloud = "https://www.ruichengai.com/_dsh/remote/" + deviceId;
const nas = origin + "/remote/" + deviceId;
const account = "account.bearer.original", ticket = "route.ticket.shortlived";
const read = name => ({ method:"POST",body:JSON.stringify({ type:"client-request",method:name,payload:{args:{}} }) });

function setup(preferred = "aliyun", overrides = {}) {
  const keys = { sessId:newSessId(), shk:randomBytes(32), saltH:randomBytes(32) };
  const peer = new E2eeSession(keys);
  const ctx = { origin, deviceId, sess:new shim.SeSession(keys),...overrides };
  const routeCalls = [];
  shim.seInstallMesh(ctx, async (url,init) => {
    routeCalls.push({ url,init });
    return Response.json({ ok:true,preferred,cloud:{ token:ticket,expires_at:Date.now()+120000 } });
  }, () => account);
  const response = env => {
    const plain = encodeHttpResponsePlain({ status:200, headers:{}, bodyBuffer:Buffer.from("result") });
    const reply = peer.seal({ kind:"http-resp",dir:"b2p",counter:0,data:plain,reqNonceB64:env.n });
    return Response.json(reply,{ headers:{ "content-type":shim.SE_CT,
      "x-dsh-e2ee":"v=2;s="+keys.sessId+";k=http-resp" } });
  };
  return { ctx, routeCalls, response, peer };
}

for (const preferred of ["aliyun","nas"]) {
  test("Web encrypted read switches away from "+preferred+" on transport failure, fresh nonce each leg", async () => {
    const { ctx,routeCalls,response } = setup(preferred);
    const seen = [];
    const send = async (url,init) => {
      const env = JSON.parse(init.body);
      seen.push({ url,init,env });
      if (seen.length === 1) return new Response("",{status:502});
      return response(env);
    };
    const res = await shim.seFetchWrapper(send,ctx,origin+"/api/session/list",read("session/list"));
    assert.equal(await res.text(),"result");
    assert.equal(routeCalls.length,1);
    assert.equal(routeCalls[0].url,origin+"/relay-api/api/mesh/route");
    assert.equal(routeCalls[0].init.headers.authorization,"Bearer "+account);
    assert.deepEqual(JSON.parse(routeCalls[0].init.body),{ device_id:deviceId });
    assert.deepEqual(seen.map(x => x.url), (preferred === "aliyun" ? [cloud,nas] : [nas,cloud]).map(x => x+"/api/session/list"));
    const edge = seen.find(x => x.url.startsWith(cloud));
    assert.equal(edge.init.headers["x-dsh-route"], ticket);
    assert.equal(edge.init.credentials,"omit");
    assert.equal(edge.init.redirect,"error");
    assert.equal(edge.init.referrerPolicy,"no-referrer");
    assert.equal(JSON.stringify(seen).includes(account),false);
    assert.equal(JSON.stringify(seen.find(x => x.url.startsWith(nas))).includes(ticket),false);
    assert.notEqual(seen[0].env.n,seen[1].env.n);
  });
}

test("Web never sends writes, unsupported contexts, other devices or private file paths to the edge", async () => {
  const { ctx,response } = setup();
  const calls = [];
  const failed = async url => { calls.push(url); throw new Error("disconnect"); };
  await assert.rejects(shim.seFetchWrapper(failed,ctx,origin+"/api/session/prompt",read("session/prompt")));
  assert.deepEqual(calls,[origin+"/api/session/prompt"]);
  const path = "/api/file?path=%2Fwork%2Fsecret.txt";
  const safe = await shim.seFetchWrapper(async (url,init) => {
    assert.equal(url,cloud+"/api/file");
    assert.equal(JSON.stringify(init).includes("secret.txt"),false);
    return response(JSON.parse(init.body));
  },ctx,origin+path);
  assert.equal(await safe.text(),"result");
  const other = origin+"/remote/dev-other/api/session/list";
  await assert.rejects(shim.seFetchWrapper(failed,ctx,other,read("session/list")));
  assert.equal(calls.at(-1),other);
  for (const change of [{ origin:"https://other.invalid" },{ sess:null },{ deviceId:"../other" }]) {
    const scoped = setup("aliyun",change);
    await delay(0);
    assert.equal(scoped.routeCalls.length,0);
  }
});

test("Web WS upgrades with a route subprotocol, retries only before open and never replays frames", async () => {
  const { ctx } = setup();
  const sockets = [];
  class Fake {
    constructor(url,protocol) {
      this.url = String(url);
      this.protocol = protocol;
      this.frames = [];
      sockets.push(this);
    }
    close() { this.onclose({ code:1000 }); }
    send(data) { this.frames.push(data); }
  }
  const Ws = shim.seMakeWsCtor(Fake,ctx);
  const ws = new Ws("/api/remote.mux");
  let opened = 0, closed = 0;
  ws.onopen = () => { opened++; };
  ws.onclose = () => { closed++; };
  await delay(0);
  assert.equal(sockets.length,1);
  assert.equal(sockets[0].protocol,"dsh."+ticket);
  assert.ok(sockets[0].url.startsWith(cloud.replace("https:","wss:")+"/api/remote.mux?w="));
  assert.equal(ws.url.includes(ticket),false);
  assert.equal(ws.protocol.includes(ticket),false);
  sockets[0].onerror({});
  assert.equal(sockets.length,2);
  assert.equal(sockets[1].protocol,undefined);
  assert.ok(sockets[1].url.startsWith(nas.replace("https:","wss:")+"/api/remote.mux?"));
  sockets[1].onopen({});
  assert.equal(opened,1);
  ws.send("payload");
  await ws._sendQ;
  assert.equal(sockets[0].frames.length,0);
  assert.equal(sockets[1].frames.length,1);
  assert.equal(JSON.parse(sockets[1].frames[0]).k,"w");
  sockets[1].onclose({ code:1006 });
  assert.equal(closed,1);
  assert.equal(sockets.length,2);
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createPushReporter } from "../push-reporter.mjs";
import { createDecisionPoller } from "../decision-poller.mjs";

const tmp = await mkdtemp(path.join(os.tmpdir(), "dsh-push-session-"));
process.env.DSH_BRIDGE_DEVICE_ID = "dev-push-session";
process.env.DSH_BRIDGE_CONFIG = path.join(tmp, "config.json");
after(() => rm(tmp, { recursive: true, force: true }));
const { createPushSession } = await import("../dsh-bridge.mjs");

// 只用假时钟和假票据，不登录、不启动服务器。
function ticket(iat, extra = {}) {
  const claims = { sub: "test", tv: 1, iat, exp: iat + 7200, ...extra };
  return "test." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".test";
}

test("上报、轮询和隧道共享票据，连续跨两次两小时到期只各换一次", async () => {
  let time = 1000, count = 0;
  const initial = ticket(time);
  const session = createPushSession({ token: initial, now: () => time * 1000, login: async () => {
    count++;
    return ticket(time);
  } });
  assert.equal(await session.tokenProvider(), initial);
  assert.equal(count, 0);
  time += 7150;
  const next = ticket(time);
  assert.deepEqual(await Promise.all([
    session.tokenProvider(), session.tokenProvider(), session.replacementFor(initial)
  ]), [next, next, next]);
  assert.equal(count, 1);
  assert.equal(await session.replacementFor(next), "");
  session.adopt(initial);
  assert.equal(await session.tokenProvider(), next);
  time += 7400; // 电脑休眠后已过期
  assert.equal(await session.tokenProvider(), ticket(time));
  assert.equal(count, 2);
});

test("隧道先换票时复用新令牌，旧请求晚到的拒绝不误停新会话", async () => {
  let calls = 0;
  const session = createPushSession({ token: ticket(1000), now: () => 8170000,
    login: () => { calls++; }, fetchImpl: async () => ({ status: 401 }) });
  const old = session.fetchImpl("mock", { headers: { authorization: "Bearer " + ticket(1000) } });
  session.adopt(ticket(8150));
  await old;
  assert.equal(await session.tokenProvider(), ticket(8150));
  assert.equal(calls, 0);
});

test("休眠后隧道重连、事件上报、决策拉取和收件回执使用同一张新票", async () => {
  const requests = [];
  const initial = ticket(1000), fresh = ticket(8300);
  let count = 0;
  const session = createPushSession({
    token: initial, now: () => 8300000, login: async () => { count++; return fresh; },
    fetchImpl: async (url, init) => {
      requests.push([new URL(url).pathname, init.headers.authorization]);
      return { status: 200, json: async () => ({ ok: true, items: [
        { id: "d1", event_id: "e1", request_id: "evt_1", decision: "deny" }
      ] }) };
    }
  });
  const options = { apiBase: "http://127.0.0.1:1", deviceId: "dev-test",
    tokenProvider: session.tokenProvider, fetchImpl: session.fetchImpl };
  const reporter = createPushReporter(options);
  const poller = createDecisionPoller({ ...options, apply: async () => {} });
  try {
    reporter._enqueue({ event_id: "e1" });
    const [replacement] = await Promise.all([
      session.replacementFor(initial), reporter._flush(), poller._tick()
    ]);
    assert.equal(replacement, fresh);
    assert.equal(count, 1);
    assert.equal(poller.status().acked, 1);
    assert.equal(reporter.status().sent, 1);
    assert.deepEqual(requests.map(([url]) => url).sort(), ["/api/notify/ack", "/api/notify/event", "/api/notify/pending"]);
    assert.ok(requests.every(([, header]) => header === "Bearer " + fresh));
  } finally {
    poller.stop();
    await reporter.stop();
  }
});

test("有效票收到 401 或 403 后立即停用，过了到期时间也不重新登录", async () => {
  for (const status of [401, 403]) {
    let time = 1000, calls = 0;
    const token = ticket(time);
    const session = createPushSession({ token, now: () => time * 1000,
      login: () => { calls++; }, fetchImpl: async () => ({ status }) });
    await session.fetchImpl("mock", { headers: { authorization: "Bearer " + token } });
    assert.equal(await session.tokenProvider(), "");
    time += 7300;
    assert.equal(await session.tokenProvider(), "");
    assert.equal(calls, 0);
  }
});

test("改密、账号变化、续签被拒后不再使用旧令牌或新令牌", async () => {
  for (const login of [() => ticket(8160, { tv: 2 }), () => ticket(8160, { sub: "other" }),
    denied => { denied(); return ""; }]) {
    const session = createPushSession({ token: ticket(1000), now: () => 8160000, login });
    assert.equal(await session.tokenProvider(), "");
    assert.equal(await session.replacementFor(ticket(1000)), "");
  }
});

test("禁用推送不发续签，暂时断网只使用未过期票据且限制重试", async () => {
  let time = 8170, count = 0;
  const session = createPushSession({ token: ticket(1000), now: () => time * 1000,
    login: () => { if (++count === 1) throw Error("offline"); return ticket(time); } });
  session.setDisabled(true);
  assert.equal(await session.tokenProvider(), ticket(1000));
  assert.equal(count, 0);
  session.setDisabled(false);
  assert.equal(await session.tokenProvider(), ticket(1000));
  time += 31;
  assert.equal(await session.tokenProvider(), "");
  assert.equal(count, 1);
  time += 30;
  assert.equal(await session.tokenProvider(), ticket(time));
  assert.equal(count, 2);
  session.setDisabled(true);
  time += 7300;
  assert.equal(await session.tokenProvider(), "");
  assert.equal(count, 2);
});

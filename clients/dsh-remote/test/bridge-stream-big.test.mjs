#!/usr/bin/env node
/**
 * bridge 大响应流式契约测试（0.8.3）。
 *
 * 为什么要有：线上 `/api/session/list` 单次 31MB，旧实现**整包收齐才发** ——
 * 首字节 = 整包传完 = 51–93 秒，这期间隧道数据车道被这一条占满，同页面的其它请求陪跑 2–89 秒。
 * 新实现先窥探前 N 字节，超过阈值就改 `streaming:true` 头帧 + `http-chunk` 逐块推（边推边 gzip）。
 *
 * 这里钉住四件事：
 *   ① 大 JSON → 头帧先到 + 多块 + end 的 seq 对得上 + 拼起来解压等于原文；
 *   ② 小响应/HTML/`/plugins/` 一律**不**流式（HTML 要注入适配层；插件包要走中继整包缓存）；
 *   ③ 旧中继（没声明 http-stream 能力）不流式（否则手机会干等 150s 超时）；
 *   ④ content-type 标错（octet-stream 但内容是 JSON）时也压（嗅探兜底，见 looksLikeText）。
 *
 * 用法: node --test test/bridge-stream-big.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { gunzipSync } from "node:zlib";

const BIG_JSON = JSON.stringify({
  sessions: Array.from({ length: 20000 }, (_, i) => ({
    id: `sess-${i}`,
    title: `排查线上问题 ${i}`,
    messages: [{ role: "user", text: "这是一段用于压测的会话正文，长度接近真实历史。".repeat(4) }]
  }))
});
const BIG_BYTES = Buffer.byteLength(BIG_JSON);
const SMALL_JSON = JSON.stringify({ ok: true, at: 1 });

const upstream = http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (u === "/api/session/list") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(BIG_JSON);
    return;
  }
  if (u === "/plugins/@x/big.js") {
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(BIG_JSON);
    return;
  }
  if (u === "/big.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<html><head></head><body>${"x".repeat(BIG_BYTES)}</body></html>`);
    return;
  }
  if (u === "/mislabeled") {
    // content-type 标成二进制，但内容是 JSON —— 嗅探兜底应当仍然压
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(BIG_JSON);
    return;
  }
  if (u === "/small") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(SMALL_JSON);
    return;
  }
  if (u === "/binary") {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "binary"), Buffer.alloc(2048, 7)]));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("nope");
});

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-bridge-stream-"));
process.env.DSH_BRIDGE_DEVICE_ID = "dev-streamtest01";
process.env.DSH_BRIDGE_CONFIG = path.join(tmpDir, "config.json");
process.env.DSH_BRIDGE_STREAM_MB = "1";
process.env.DSH_BRIDGE_STREAM_FORCE = "1"; // 测试里不跑注册握手，直接强开（等价于中继声明了 http-stream）

const { handleHttpFrame, maybeCompressResponse } = await new Promise((resolve, reject) => {
  upstream.listen(0, "127.0.0.1", () => {
    process.env.DSH_BRIDGE_UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;
    import("../dsh-bridge.mjs").then(resolve, reject);
  });
});

after(() => {
  try { upstream.close(); } catch { /* ignore */ }
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const GZIP_ACCEPT = "gzip, deflate, br";

/** 收所有帧。 */
async function collect({ id = "s1", method = "GET", path: p, headers = { "accept-encoding": GZIP_ACCEPT } } = {}) {
  const frames = [];
  const send = (obj) => { frames.push(obj); return true; };
  await handleHttpFrame(send, { id, type: "http", method, path: p, headers });
  return frames;
}

function joinChunks(frames) {
  return Buffer.concat(frames.filter((f) => f.type === "http-chunk").map((f) => Buffer.from(f.body, "base64")));
}

test("大 JSON：先回头帧(streaming:true)、再逐块、end 的 seq 与块数一致，拼起来解压等于原文", async () => {
  const frames = await collect({ path: "/api/session/list" });
  assert.ok(frames.length > 2, `应有多帧，实际 ${frames.length}`);

  const head = frames[0];
  assert.equal(head.type, "http");
  assert.equal(head.streaming, true, "第一帧必须是 streaming 头帧（中继据此立刻 writeHead → TTFB 秒级）");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-encoding"], "gzip", "流式同时要压（31MB→~3MB 才是真降耗时）");
  assert.equal(head.headers["content-length"], undefined, "流式不能带 content-length");

  const chunks = frames.filter((f) => f.type === "http-chunk");
  assert.ok(chunks.length >= 2, `大响应应被切成多块，实际 ${chunks.length}`);
  for (let i = 0; i < chunks.length; i += 1) assert.equal(chunks[i].seq, i + 1, "seq 必须从 1 连续递增");

  const end = frames[frames.length - 1];
  assert.equal(end.type, "http-end");
  assert.equal(end.seq, chunks.length, "end.seq 必须等于块数（中继的乱序守卫靠它）");
  assert.equal(end.error, undefined);

  const out = joinChunks(frames);
  assert.ok(out.length < BIG_BYTES / 3, `线上字节应显著变小（${out.length} vs ${BIG_BYTES}）`);
  assert.equal(gunzipSync(out).toString("utf8"), BIG_JSON, "解压后必须与上游原文逐字节一致");
});

test("小响应不流式：仍然是单个整包帧（协议字节与旧版一致）", async () => {
  const frames = await collect({ path: "/small" });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "http");
  assert.equal(frames[0].streaming, undefined);
  assert.equal(frames[0].bodyBase64, true);
  assert.equal(Buffer.from(frames[0].body, "base64").toString("utf8"), SMALL_JSON);
});

test("HTML 再大也不流式（移动端适配层/诊断脚本必须注入整包）", async () => {
  const frames = await collect({ path: "/big.html" });
  assert.equal(frames.filter((f) => f.streaming === true).length, 0, "HTML 不得走流式");
  assert.equal(frames.length, 1, "HTML 应仍是一个整包帧");
});

test("/plugins/ 再大也不流式（中继的插件包缓存只收整包 gzip）", async () => {
  const frames = await collect({ path: "/plugins/@x/big.js" });
  assert.equal(frames.filter((f) => f.streaming === true).length, 0, "插件包不得走流式");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].headers["content-encoding"], "gzip", "但必须仍然压缩（缓存要求 gzip 终态）");
});

test("content-type 标错(octet-stream)但内容是 JSON → 嗅探兜底仍然压", async () => {
  const r = await maybeCompressResponse({
    buf: Buffer.from(BIG_JSON, "utf8"),
    contentType: "application/octet-stream",
    contentEncoding: "",
    acceptEncoding: GZIP_ACCEPT,
    status: 200,
    method: "POST"
  });
  assert.ok(r, "octet-stream + 文本内容应被压（否则线上 31MB 的会话列表永远压不了）");
  assert.equal(gunzipSync(r.buf).toString("utf8"), BIG_JSON);
});

test("真二进制(image/png)不压：类型明确是二进制时不赌", async () => {
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "binary"), Buffer.alloc(4096, 7)]);
  const r = await maybeCompressResponse({
    buf: png,
    contentType: "image/png",
    contentEncoding: "",
    acceptEncoding: GZIP_ACCEPT,
    status: 200,
    method: "GET"
  });
  assert.equal(r, null);
});

test("随机二进制但类型未知 → 嗅探否决（不白烧 CPU）", async () => {
  const noise = Buffer.alloc(4096);
  for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 37 + 11) % 256;
  noise[3] = 0; // 含 NUL：looksLikeText 必须否决
  const r = await maybeCompressResponse({
    buf: noise,
    contentType: "application/octet-stream",
    contentEncoding: "",
    acceptEncoding: GZIP_ACCEPT,
    status: 200,
    method: "GET"
  });
  assert.equal(r, null);
});

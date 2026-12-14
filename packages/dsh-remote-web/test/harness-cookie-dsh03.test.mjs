#!/usr/bin/env node
/**
 * DSH 0.3 兼容：手机端出现宿主自带的「Connect to this Host」登录页（401）的回归。
 *
 * 背景（2026-12-14 升级到 DSH 0.3.0-rc.1 后实测）：
 *   DSH 0.3 把浏览器鉴权从 Connection 服务移走 —— `connection.authenticatedUrl` 不再存在，
 *   改由 remote-connection / host-authentication-token 负责。插件仍走旧路径 → 取不到
 *   `?token=` 登录地址 → 从不写 `.harness-cookie.<authority>.json` → bridge 带不上 Cookie →
 *   手机镜像页直接看到宿主自己的「Connect to this Host」登录/配对页。
 *
 * 修法：0.3 下主动 emit `webserver/entry-url`（host-authentication-token 的监听器会把带
 *   进程 launch token 的登录地址追加进 entries），从中取回带 token 的 URL，再 fetch 换
 *   `dsh-auth-*` Cookie —— 与旧路径等价。本用例锁住该分支存在、旧路径仍保留、不再因
 *   connection 服务没有 authenticatedUrl 就提前放弃。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
const START = SRC.indexOf("async function mintHarnessCookie");
const END = SRC.indexOf("function readHarnessCookie");
assert.ok(START > 0 && END > START, "应能定位 mintHarnessCookie（改名请同步本用例）");
const MINT = SRC.slice(START, END);

test("DSH 0.3：connection.authenticatedUrl 缺失时不会提前放弃，走 webserver/entry-url 取 token 地址", () => {
  assert.match(MINT, /webserver\/entry-url/, "应主动 emit webserver/entry-url 收集登录地址");
  assert.match(MINT, /entries\.find\(/, "应从 entries 中挑选带 token 的地址");
  assert.ok(MINT.includes("/[?&]token=/"), "只认可带 token 参数的登录地址");
  assert.doesNotMatch(MINT, /if \(!svc\) return false;/, "不能再因为没有 authenticatedUrl 就 return false");
  assert.match(MINT, /if \(!tokenUrl\) return false;/, "只有两条路都拿不到地址才放弃");
});

test("DSH 0.2.x 旧路径保持：仍优先使用 connection.authenticatedUrl", () => {
  assert.match(MINT, /typeof holder\.authenticatedUrl === "function"/);
  assert.match(MINT, /svc\.authenticatedUrl\(/, "旧 API 仍应优先调用");
  assert.match(MINT, /fetch\(tokenUrl, \{ redirect: "manual"/, "继续用 ?token= 换 Cookie（不跟随重定向）");
});

test("取到的仍是 dsh-auth-* Cookie 且落盘按 authority 分文件", () => {
  assert.match(MINT, /cookie\.startsWith\("dsh-auth-"\)/);
  assert.match(MINT, /harnessCookieFileFor\(out\.authority\)/);
});

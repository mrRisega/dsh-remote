#!/usr/bin/env node
/**
 * 第三方皮肤（如 @smalltailqwq/dsh-client-ui-skin-maid-atelier + deepwhale-manager）兼容护栏。
 *
 * 故障（2026-12-14 生产反馈，真机 390×844 复现）：
 *   装了皮肤插件后，手机镜像页打开侧栏，外壳变成纵向 flex、侧栏仍按皮肤自己的 300px 固定层
 *   且 z-index 只有 60，皮肤自己的 drawerMask（z 70）盖在侧栏上面 → 侧栏里的会话/按钮点不动，
 *   主内容被挤成右侧一条缝。根因是皮肤在 ≤700px 注入的规则
 *     html:not([data-maid-nav-mode=rail]) body[data-dsh-maid-atelier] ... !important
 *   特异性高于本适配层原来的 `div.dsh-ma-frame { grid-template-columns: ... !important }`。
 *
 * 修复：窄屏下用 inline !important 把外壳写回适配层布局（inline important 高于任何样式表
 * important），并在 pump 每拍重放（官方会重写 inline gridTemplateColumns / 侧栏 width）。
 * 本文件是源码/injected 脚本契约：保证这段守护存在、接线在 pump 与 sync 上、且不改动宽屏行为。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { injectMobileAdapter } from "../mobile-adapter.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(HERE, "..", "mobile-adapter.mjs"), "utf8");
const INJECTED = injectMobileAdapter("<!doctype html><html><head></head><body></body></html>").html;

test("皮肤兼容守护：存在 shellGuardLocal 且用 inline !important 写回三列布局", () => {
  assert.match(INJECTED, /const shellGuardLocal = \(\) => \{/, "应有 shellGuardLocal");
  assert.match(INJECTED, /setProperty\(prop, val, "important"\)/, "必须用 inline !important（样式表 !important 会被皮肤的更高特异性压过）");
  assert.match(INJECTED, /grid-template-columns", "0 minmax\(0, 1fr\) 0"/, "宽屏适配层的三列轨道");
  assert.match(INJECTED, /body\[data-dsh-maid-atelier\]/, "检测女仆工坊皮肤（且不依赖其混淆类名）");
  assert.match(INJECTED, /fcs\.display !== "grid"/, "也要通用检测：外壳被任何皮肤改成非 grid 也算被改写");
});

test("皮肤兼容守护：窄屏才介入，宽屏只清理自己写过的 inline 属性", () => {
  assert.match(INJECTED, /if \(!NARROW\(\)\) \{[\s\S]*?removeProperty/, "退出窄屏时清理自己写过的属性");
  assert.match(INJECTED, /if \(!skinOn && !frameHijacked && !sbHijacked\) return;/, "没有皮肤且布局正常时不动任何东西");
});

test("皮肤兼容守护：已接入 sync() 与 pump 每拍重放", () => {
  assert.match(INJECTED, /try \{ shellGuardLocal\(\); \} catch \(eShell0\)/, "sync() 里调用");
  assert.match(INJECTED, /try \{ if \(maShellGuard\) maShellGuard\(\); \} catch \(eShellGuard\)/, "pump 每拍调用（官方重写 inline style 后能拉回）");
  assert.match(INJECTED, /let maShellGuard = null;/, "跨 boot()/pump 的模块级引用");
});

test("皮肤兼容守护：z-index 恢复到 300/310（高于官方 drawerMask 70 与适配层 scrim 290）", () => {
  assert.match(INJECTED, /z-index", document\.documentElement\.classList\.contains\("dsh-ma-sidebar-open"\) \? "310" : "300"/);
});

test("注入体仍不含反引号（模板字符串约束）", () => {
  assert.equal(INJECTED.includes("`"), false);
});

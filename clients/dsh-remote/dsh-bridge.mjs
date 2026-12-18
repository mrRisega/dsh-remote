#!/usr/bin/env node
/**
 * dsh-bridge — 电脑端守护进程:把手机流量桥接到本地 dsh web(127.0.0.1:3080)
 *
 * 架构(唯一模式,隧道模式):
 *   手机 ──nginx /remote/<deviceId>/──▶ relay-router ──WS 隧道(/ _bridge)──▶ 本进程 ──HTTP/WS──▶ dsh web
 *
 * 流程:
 *   1. 解析稳定 deviceId + ed25519 公钥(缺省生成并持久化到 .dsh-config.json)
 *   2. 账号认证拿 JWT(DSH_BRIDGE_TOKEN 或 手机号/邮箱+密码)
 *   3. 向账号 API 登记设备(POST /api/devices,带 device_id)
 *   4. 连 router / _bridge,注册 {type:"tunnel-register", deviceId, token};
 *      收到 router 转发的 http/ws-* 帧 → 处理 → 回包
 *
 * 帧协议(JSON;超大帧自动分块):
 *   ── 通用分块信封(任意方向) ──
 *     { "__chunk": { "id": <chunkId>, "n": <总块数>, "i": <第 i 块>, "data": <字符串分片> } }
 *     接收方按 chunkId 攒齐 n 块后 JSON.parse 拼接结果,再按 type 分发。
 *
 *   ── HTTP 透明代理 ──
 *     → { "id", "type":"http", "method", "path", "headers":{...}, "body":<base64>, "bodyBase64":true }
 *     ← { "id", "type":"http", "status", "headers":{...}, "body":<base64>, "bodyBase64":true }
 *     bridge 转发时:Host 由 fetch/ws 自动取上游 authority(127.0.0.1:3080,满足 loopback 围栏),
 *     显式剥离 Origin、Sec-Fetch-*、Cookie、Referer 等浏览器标记,保证通过 dsh web 的信任围栏。
 *
 *   ── WebSocket 透传(覆盖 /api/remote.mux|host 下行流) ──
 *     ⚠️ 修正(2026-09-20):此处原写 /api/events.mux —— 该路径在本版 DSH 里**不存在**
 *     (全包 grep 零命中),真路径是 /api/remote.mux(@deepseek-ai/dsh-api-gateway 的
 *     REMOTE_STREAM_MUX_PATH)。线上未出问题是因为本文件对路径**透明透传**、由浏览器决定
 *     请求哪个路径;但错的注释会把后来者带沟里(微信通道订阅事件流时会照着它写)。
 *     → { "id", "type":"ws-open", "path", "headers":{...} }      ← { "id","type":"ws-open","ok":true|false,"code"?,"reason"? }
 *       【2026-10-23 快速应答】校验通过立刻回 {ok:true,fast:true}，随后才连上游；上游建立期间手机发来的
 *       ws-msg 先排队、open 后按序补发。上游最终失败 → 回 {type:"ws-close",code:1011,retryable:true}
 *       （此时 router 已把手机 WS 交接给上层，不能再回 ws-open 失败帧）。E2EE 会话缺失/未验证仍先拒绝：
 *       {ok:false,code:1008,retryable:true,action:"rehandshake"}（手机自动重握手，不逼用户重新解锁）。
 *     → { "id", "type":"ws-msg",  "data":<文本|base64>, "binary"? }
 *     ← { "id", "type":"ws-msg",  "data":<文本|base64>, "binary"? }
 *     → { "id", "type":"ws-close", "code"?, "reason"? }          ← { "id","type":"ws-close","code"?,"reason"? }
 *     ws 会话以帧 id 为 key;隧道断开时全部关闭。
 *     发送侧有「控制帧快速通道」(ws-open/ws-close/http-end 等可在大响应分片之间插队，
 *     发送缓冲超过高水位时暂停灌分块) —— 见 makePrioritySender 上方长注释。
 *
 * 环境:
 *   DSH_BRIDGE_TUNNEL_URL  必填:relay-router 地址(如 ws://127.0.0.1:13444 或 wss://relay.example.com)
 *   DSH_BRIDGE_DEVICE_ID   覆盖稳定 deviceId(缺省读/写 .dsh-config.json 的 device_id)
 *   DSH_BRIDGE_UPSTREAM    上游 dsh web(默认 http://127.0.0.1:3080)
 *   DSH_BRIDGE_EMAIL       账号邮箱(与 DSH_BRIDGE_PASSWORD 一起自动登录拿 JWT;手机号用 DSH_BRIDGE_PHONE)
 *   DSH_BRIDGE_PHONE       账号手机号
 *   DSH_BRIDGE_PASSWORD    账号密码
 *   DSH_BRIDGE_TOKEN       JWT(直接给 token;优先级高于 手机号/邮箱+密码)
 *   DSH_BRIDGE_API         账号 API 地址(默认云端服务地址;自建模式无需设置)
 *   DSH_BRIDGE_LOCAL_KEY   开源自部署:访问密钥(设后经 router POST /_login 换本地 JWT,免账号体系)
 *   DSH_BRIDGE_HEARTBEAT_MS 隧道心跳间隔(默认 20000ms)
 *   DSH_BRIDGE_HEARTBEAT_ADAPT=0        关闭心跳自适应(退回"固定窗口 2 拍"的旧契约)
 *   DSH_BRIDGE_HEARTBEAT_MAX_MISSED    判定窗口上限拍数(默认 4,范围 1-8)
 *   DSH_BRIDGE_TUNNEL_BULK_HWM_KB      发送缓冲高水位(默认 64KB;弱网可调低)
 *   DSH_BRIDGE_TUNNEL_CHUNK_KB         大帧分片大小(默认 64KB)
 *   DSH_MOBILE_ADAPTER   经隧道访问的官方 dsh web 移动端适配注入开关:0 关闭(默认开启,仅 ≤820px 生效)
 *
 * E2EE(Phase-2,见 docs/e2ee-protocol.md):
 *   - 账号模式(非 DSH_BRIDGE_LOCAL_KEY)启动时用 device-login 同一账号密码派生 MK(仅内存,
 *     不落盘);服务端 /api/e2ee-params 返回 enabled=false / 401 / 无密码 / 派生失败 → 明文 v1 回退。
 *   - 开关与状态写入 <relayDir>/.e2ee-state.json {enabled, reason, profile, epoch, caps};
 *     DSH_BRIDGE_E2EE=0 或配置 e2ee:false 可本地关闭;DSH_BRIDGE_E2EE_STATE 可覆盖状态文件路径。
 *   - 【2026-10-23】会话材料加密落盘 <relayDir>/.e2ee-sessions.enc(storeKey=HKDF(MK)、AES-256-GCM、
 *     0600、原子写),bridge 重启后恢复(24h 滑动 TTL),手机旧票不再变死票;DSH_BRIDGE_E2EE_SESSIONS=0
 *     可关闭持久化,DSH_BRIDGE_E2EE_STORE_DIR 可覆盖目录。方案/信任边界见 e2ee-client.mjs 同段注释。
 *   - 帧体带信封标记(content-type: application/vnd.dsh.e2ee-v2 或 x-dsh-e2ee)= 已加密:
 *     HTTP 解封→转发上游→响应封回;WS 逐消息封/解。任何解封失败显式
 *     502 + x-dsh-e2ee-error / ws-close 1008,绝不静默降级。
 *   - 控制通道 /_e2ee/ctrl(device/channel 形态)不连上游,跑 §5.2 握手(hello/ack/探测);
 *     数据流 ws-open 携带 &e2ee=<sessId>&w=<8B hex>,探测通过前不转发任何数据。
 *
 * E2EE Phase-4(镜像页 shim,见 e2ee-shim.mjs / e2ee-shim-script.js):
 *   - doHttp 在 text/html 注入 mobile-adapter 之后、压缩/封包之前,对「e2ee.enabled ∧
 *     DSH_E2EE_SHIM≠0」的官方 dsh web 响应注入镜像页加密 shim(读 native.html 一次性
 *     交接单重建会话 → 拦截其 /api·/sidebar·/git·/pet 与数据 WS,信封密文化)。
 *   - 灰度默认关(e2ee.enabled=false)→ 不注入、镜像页保持既有明文路径(零行为)。
 */

import WebSocket from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execSync, spawnSync } from "node:child_process";
import { meshSupported, startMesh } from "./src/mesh.mjs";
import { allowedInner, sealedFrame } from "./src/mesh-lan.mjs";
import { readFileAttachment } from "./src/file-attachment.mjs";
import { randomUUID, randomBytes, generateKeyPairSync, createHash, createECDH, createCipheriv, hkdfSync } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip as gzipCb, createGzip } from "node:zlib";
import { Readable } from "node:stream";
// 移动端适配层(经隧道访问的官方 dsh web 窄屏注入;DSH_MOBILE_ADAPTER=0 可关闭,默认开启)
import { maybeInjectMobileAdapter } from "./mobile-adapter.mjs";
import { maybeInjectMirrorDiag } from "./mirror-diag.mjs";
import { discoverUpstream, resolveUpstreamHint, FALLBACK_UPSTREAM } from "./upstream-discovery.mjs";
// 渠道归因码（安装器 --ref → .dsh-config.json 的 ref_code）的归一化规则，与安装器/插件同一份契约。
import { normalizeRefCode } from "./src/channel-ref.mjs";
// 镜像页 E2EE 加密 shim(Phase-4):text/html 注入;DSH_E2EE_SHIM=0 可关闭,叠加 e2ee.enabled 灰度门
import { maybeInjectE2eeShim } from "./e2ee-shim.mjs";
// E2EE(端到端加密)客户端基建(Phase-2):MK 派生/会话密钥/信封/握手/开关
// 仅在 runTunnel(账号模式)里初始化;被测试 import(未走 main)时保持禁用 → v1 路径不变。
import {
  E2eeError,
  E2eeService,
  HttpNonceGuard,
  ENVELOPE_CONTENT_TYPE,
  decodeHttpRequestPlain,
  encodeHttpResponsePlain,
  hasEnvelopeMarker,
  parseWsE2eeParams,
  stripPlainWantHeader,
  wantsBinaryResponsePlain,
  writeE2eeStateFile
} from "./e2ee-client.mjs";
// 微信机器人通道(编排层):绑定控制面 + 出站通知路由 + 入站长轮询。
// ⚠️ 微信流量只走「腾讯 ilink ↔ 本机」,**不经我们的 relay**;DSH 事件走本机回环。
// 总开关 DSH_WECHAT=0(默认开启);未绑定时只起控制面,不起长轮询。
import { createWeChatRuntime } from "./wechat-runtime.mjs";
import { createPushReporter } from "./push-reporter.mjs";
import { createDecisionPoller } from "./decision-poller.mjs";
import { createApprovalCoordinator } from "./approval-coordinator.mjs";
import { createAgentRuntime } from "./agent/index.mjs";
// 企业微信「智能机器人」长连接通道（task-21，2026-11-07）：Bot ID + Secret 直连官方 WebSocket，
// 电脑在线即可双向联动。**默认关闭**：没有 `im-bots.json` / 未启用 / 缺凭据时什么都不起。
// 与微信机器人通道（iLink 长轮询）互相独立：两条通道可同时开，也可以都不开。
import { createWecomBotController } from "./wecom-bot.mjs";
// 钉钉 Stream 模式长连接（2026-11-08）：与企微同构、零新增依赖；默认关闭，配置在 im-bots.json 的 dingtalk 段。
import { createDingtalkBotController } from "./dingtalk-bot.mjs";
// 钉钉「扫码一键创建机器人」授权会话：**持久化 + 断点续轮询**（2026-11-08）。
// 根因：device_code 只存在插件进程内存 → 面板关/宿主重启就丢，而凭据只在 poll SUCCESS 那次返回。
// 现在授权会话落盘在 <relayDir>/im-dingtalk-auth.json，bridge 启动即续轮询，桥在跑就能接住。
import {
  resumeDingtalkAuth,
  startDingtalkAuthCommandWatcher,
  stopDingtalkAuthCommandWatcher,
  stopDingtalkAuthPolling
} from "./dingtalk-auth.mjs";
// 飞书通道：官方 SDK 按需下载（41MB，不随包分发）、懒加载；未启用时零副作用
import { createFeishuBotController } from "./feishu-bot.mjs";

// ---------- 强制直连:清除代理环境变量 ----------
// 家庭网络常配 Clash 等代理(127.0.0.1:7890),node 的 ws/fetch 会继承
// http_proxy/https_proxy 导致到信令 WSS 的 TLS 握手失败(SSL_ERROR_SYSCALL)。
// bridge 必须直连 relay,不受本机代理影响。
for (const k of ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "no_proxy", "NO_PROXY"]) {
  delete process.env[k];
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(THIS_DIR, "..", "..");
// 配置路径:dsh-setup 总会显式传入 DSH_BRIDGE_CONFIG;npm 安装时默认落到 ~/.dsh-remote
/** 是否是「受管安装」(npm 装到 node_modules / 安装器显式给配置):决定状态/会话库是否落盘。 */
const IS_MANAGED_INSTALL = ROOT.includes(`${path.sep}node_modules${path.sep}`);
const DEFAULT_CONFIG = path.join(
  IS_MANAGED_INSTALL ? path.join(os.homedir(), ".dsh-remote") : ROOT,
  ".dsh-config.json"
);
const CONFIG_PATH = process.env.DSH_BRIDGE_CONFIG || DEFAULT_CONFIG;
// 隧道模式(唯一):bridge 主动 WS 连 relay-router 的 /_bridge
const TUNNEL_URL = (process.env.DSH_BRIDGE_TUNNEL_URL || "").replace(/\/+$/, "");
/**
 * 隧道心跳间隔（C5）。
 *
 * 为什么从 15s 调到 20s：生产上"30 秒级断连、75% 的隧道会话活不过 60s"（诊断报告 R2），
 * 15s 的心跳 + "丢一次 pong 就断" 让弱网（丢包 5%）下的正常抖动被当成故障，
 * 每次误断都会重连重建隧道 + 打断在途请求。20s 与中继/nginx 的 3600s read timeout 无关，
 * 只影响"多久发现半开连接"：健康链路最坏 2 拍（≈40s）发现真死连接；自适应放宽后最多 4 拍
 * （≈80s，见 adaptiveHeartbeat），仍远小于移动网络常见的 NAT 空闲超时（通常 2~5 分钟）。
 */
export const TUNNEL_HEARTBEAT_DEFAULT_MS = 20_000;
/** 连续丢多少个 pong 才判定隧道已死（C5：旧实现丢 1 次就 terminate，弱网误判率过高）。 */
export const HEARTBEAT_MAX_MISSED_PONGS = 2;
const TUNNEL_HEARTBEAT_MS = Math.max(100, Number(process.env.DSH_BRIDGE_HEARTBEAT_MS) || TUNNEL_HEARTBEAT_DEFAULT_MS);
/**
 * 上游 dsh web 的地址。
 *
 * ⚠️ 这里**不能**只信环境变量 + 写死 3080（2026-09-23 两起用户实测）：
 *   ① `dsh web --port 8090` / `--port 0`（系统分配）→ 3080 没人听；
 *   ② **DSH Desktop**（Electron 壳 `dsh-plugin-desktop`）默认 43120，被占用还会 +1。
 * bridge 与 watcher 共用同一份发现实现（`upstream-discovery.mjs`）：
 *   显式环境变量 > `<relayDir>/.dsh-upstream`（插件半用 ctx.webServer.port 落盘）> DSH_WEB_URL
 *   > **动态发现**（本机 dsh 进程实际监听端口 + Desktop 端口区间，且每个候选都做身份校验）。
 *
 * 用 `let` 是因为：① 发现发生在启动之后（异步）；② 上游端口变了要能在**不重启 bridge** 的前提下跟上。
 */
const RELAY_DIR = path.dirname(CONFIG_PATH);
let UPSTREAM = (() => {
  const hint = resolveUpstreamHint({ relayDir: RELAY_DIR });
  return hint.url || FALLBACK_UPSTREAM;
})();
// 微信机器人通道总开关:DSH_WECHAT=0 关闭(默认开启)。控制面只 bind 回环,且必须带 bridge_secret。
const WECHAT_DISABLED = String(process.env.DSH_WECHAT || "") === "0";
// 默认云端服务地址（dsh-remote setup 会显式传入；自建模式无需账号 API）
const API_BASE = (process.env.DSH_BRIDGE_API || "https://dsh.ruichengai.com:13443/relay-api").replace(/\/+$/, "");
const EMAIL = process.env.DSH_BRIDGE_EMAIL || "";
// 手机号优先;兼容旧的 DSH_BRIDGE_EMAIL(过渡期)
const PHONE = process.env.DSH_BRIDGE_PHONE || EMAIL;
const PASSWORD = process.env.DSH_BRIDGE_PASSWORD || "";
const TOKEN = process.env.DSH_BRIDGE_TOKEN || "";

// ---------- 本机稳定指纹(同机重装识别;供服务端自动顶替旧设备) ----------

/**
 * 读取与安装无关的机器级唯一值：macOS IOPlatformUUID / Linux machine-id / Windows MachineGuid。
 * 用途只有一个：同机卸载重装后被服务端认成同一台设备（自动顶替旧设备记录）。
 * 拿到的值**只在本机哈希**（见 machineFingerprint），原文绝不上报。
 */
function machineUniqueId() {
  if (process.env.DSH_BRIDGE_MACHINE_FP) return String(process.env.DSH_BRIDGE_MACHINE_FP).slice(0, 64);
  if (process.platform === "darwin") {
    // ⚠️ 必须用**绝对路径**：由 launchd 拉起时 PATH 来自 plist（实测 /usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin），
    // **不含 /usr/sbin** —— 而 ioreg 恰好就在那里。用裸名会得到
    // "/bin/sh: ioreg: command not found"（真机日志实测），于是这里静默返回 ""，
    // 指纹退化成 hostname 哈希：用户改一次主机名就被服务端当成新设备 —— 与 Windows 那条是同一个 bug。
    for (const ioreg of ["/usr/sbin/ioreg", "ioreg"]) {
      try {
        const out = execSync(`${ioreg} -rd1 -c IOPlatformExpertDevice`, { encoding: "utf8", timeout: 5000 });
        const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
        if (m && m[1]) return m[1];
      } catch { /* 换下一个候选 */ }
    }
  } else if (process.platform === "linux") {
    for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try {
        const s = fs.readFileSync(f, "utf8").trim();
        if (s) return s;
      } catch { /* 继续 */ }
    }
  } else if (process.platform === "win32") {
    // Windows 既没有 IOPlatformUUID 也没有 machine-id，取注册表 MachineGuid
    //（Windows 安装时生成、之后稳定）—— 语义与 Linux 的 machine-id 一致：都是"每次安装一个"，
    // 所以"重装 dsh-remote 后仍认成同一台设备"这个唯一用途完全成立。
    //
    // 为什么不用 PowerShell/WMI 的 Win32_ComputerSystemProduct.UUID：
    //   · reg.exe 恒定存在于 System32，启动约 20ms；PowerShell 启动要几百毫秒；
    //   · PowerShell 在受限语言模式 / AppLocker 的企业机器上可能被策略直接禁掉，
    //     而拿不到指纹时只能退回 hostname（用户一改主机名就被当成新设备）—— 正是要修的问题；
    //   · 走 spawnSync 传数组参数，不经过 cmd.exe，因而没有引号/空格/中文路径的转义坑。
    // 同样不赌 PATH：优先 System32 下的绝对路径，取不到再退回裸名（macOS 那条就是这么栽的）。
    const regCandidates = [];
    if (process.env.SystemRoot) regCandidates.push(`${process.env.SystemRoot}\\System32\\reg.exe`);
    regCandidates.push("reg");
    for (const reg of regCandidates) {
      try {
        const r = spawnSync(reg, ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
          { encoding: "utf8", timeout: 5000, windowsHide: true });
        const m = r && r.status === 0
          ? /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{16,})/.exec(String(r.stdout || ""))
          : null;
        if (m && m[1]) return m[1];
      } catch { /* 换下一个候选 */ }
    }
  }
  return ""; // 读不到(如容器/受限环境) → 回退宿主名指纹
}
/** 稳定指纹:机器唯一值哈希;同机卸载重装后不变。 */
function machineFingerprint() {
  const base = machineUniqueId() || `${os.hostname()}|${os.platform()}`;
  return createHash("sha256").update(`dsh-remote/machine/v1:${base}`).digest("hex").slice(0, 32);
}
const MACHINE_FP = machineFingerprint();

/** 绑定/登录失败提示文件:供 dsh web 插件面板读取并展示(如“注册失败,已达到上限”)。 */
const BIND_ERROR_FILE = path.join(path.dirname(CONFIG_PATH), ".bind-error.json");
function persistBindError(payload) {
  try {
    fs.mkdirSync(path.dirname(BIND_ERROR_FILE), { recursive: true });
    fs.writeFileSync(BIND_ERROR_FILE, JSON.stringify({ ...payload, at: Date.now() }, null, 2), { mode: 0o600 });
  } catch { /* 非关键 */ }
}
function clearBindError() {
  try { fs.rmSync(BIND_ERROR_FILE, { force: true }); } catch { /* 非关键 */ }
}

/**
 * bridge 运行状态文件:供 dsh web 插件面板判定「设备是否已在中继注册成功」(连接阶段 online)。
 * 面板用它把「bridge 进程在跑」与「设备已注册、手机端真的能用」区分开——后者才是用户关心的状态,
 * 只按进程存活判断会谎报可用。
 *   { pid, heartbeat_at, device_id, started_at, account_bound_at, tunnel_registered_at, phase, last_error? }
 *
 * `pid` / `heartbeat_at` 是 **bridge 自证存活**的第二判据(2026-10 `bridge_wedged` 事故):
 *   · 进程启动时写一次 `pid: process.pid`;
 *   · 心跳拍里节流刷新 `heartbeat_at`(≥10s 一次,失败静默)。
 * 插件侧可以据此用「state.pid 活着 + heartbeat 新鲜」判断桥是否在跑，**不必**依赖
 * 按镜像名(node.exe)扫描 —— Electron 宿主拉起的进程名压根不是 node.exe，扫描会漏。
 *
 * 每次进程启动都 reset 一次:上一轮进程的成功记录不能代表当前这一轮。
 */
const BRIDGE_STATE_FILE = path.join(path.dirname(CONFIG_PATH), ".dsh-bridge-state.json");
function persistBridgeState(patch, opts = {}) {
  try {
    fs.mkdirSync(path.dirname(BRIDGE_STATE_FILE), { recursive: true });
    let base = {};
    if (!opts.reset) {
      try { base = JSON.parse(fs.readFileSync(BRIDGE_STATE_FILE, "utf8")) || {}; } catch { base = {}; }
    }
    fs.writeFileSync(BRIDGE_STATE_FILE, JSON.stringify({ ...base, ...patch, at: Date.now() }, null, 2), { mode: 0o600 });
  } catch { /* 非关键:面板侧还有日志/账号兜底判据 */ }
}

/**
 * 状态文件心跳:把「我这一秒确实还活着」写进 `.dsh-bridge-state.json`(节流 ≥10s)。
 *
 * 为什么要节流:心跳拍的默认间隔是 20s(TUNNEL_HEARTBEAT_MS),但 RTT 好时自适应会缩短;
 * 每拍都整文件重写既没必要(面板轮询 2~3s,10s 粒度足够"新鲜")又增加与读侧撞车的机会。
 * 失败一律静默:状态文件只是**附加**判据,写不进去不得影响隧道(旧行为保持)。
 */
const STATE_HEARTBEAT_MIN_MS = 10_000;
let lastStateHeartbeatAt = 0;
function stampBridgeHeartbeat() {
  const now = Date.now();
  if (now - lastStateHeartbeatAt < STATE_HEARTBEAT_MIN_MS) return;
  lastStateHeartbeatAt = now;
  persistBridgeState({
    pid: process.pid,
    heartbeat_at: now,
    // 【0.7.10 / W1-T3】E2EE 死会话拒绝计数（见 noteE2eeWsReject 的说明）。
    // 跟着心跳一起落盘：不额外写盘、不加定时器；旧面板/旧插件读到多余字段一律忽略。
    e2ee_ws_reject_locked: e2eeWsRejectStats.locked,
    e2ee_ws_reject_disabled: e2eeWsRejectStats.disabled,
    e2ee_ws_reject_at: e2eeWsRejectStats.lastAt
  });
}

/**
 * 【0.7.10 / W1-T3】E2EE 会话拒绝计数 —— **只做可观测，不改任何协议行为**。
 *
 * 生产复盘（2026-10）：WS 升级被拒里 71.8% 是 `e2ee_session_locked`（死会话），涉 163 用户；
 * 0.7.3+ 已闭环（手机侧清内存会话 + 连续 3 次失败作废交接单 + 每页一次受控 reload；
 * bridge 侧回 `retryable:true, action:"rehandshake"` 让手机自动重握手）。但「死会话占比
 * 降到多少」此前只在 nginx/router 侧可见，客户端自己答不出来。
 *
 * 这里把本进程的拒绝次数记下来、随心跳写进状态文件（面板「复制诊断信息」会带上一行），
 * 于是支持包/诊断信息本身就能回答「这台机器还在被死会话打吗」。
 * 落盘节流 ≥10s：死循环期一台设备一天能拒近万次，绝不能每拒一次就写盘。
 */
const e2eeWsRejectStats = { locked: 0, disabled: 0, lastAt: 0 };
const E2EE_REJECT_FLUSH_MIN_MS = 10_000;
let lastE2eeRejectFlushAt = 0;
function noteE2eeWsReject(kind) {
  if (kind === "disabled") e2eeWsRejectStats.disabled += 1;
  else e2eeWsRejectStats.locked += 1;
  const now = Date.now();
  e2eeWsRejectStats.lastAt = now;
  if (now - lastE2eeRejectFlushAt < E2EE_REJECT_FLUSH_MIN_MS) return;
  lastE2eeRejectFlushAt = now;
  persistBridgeState({
    e2ee_ws_reject_locked: e2eeWsRejectStats.locked,
    e2ee_ws_reject_disabled: e2eeWsRejectStats.disabled,
    e2ee_ws_reject_at: e2eeWsRejectStats.lastAt
  });
}

// ---------- 安装来源 / 版本(服务端设备行统计约定) ----------
// DSH_BRIDGE_INSTALL_SOURCE 由一键安装器(dsh-setup.mjs)注入 = npx;未设置表示这台电脑走的是
// 「插件市场装面板插件 + 插件自愈补装运行环境」那条路径 = plugin_market;白名单外一律 unknown。
const INSTALL_SOURCE_VALUES = new Set(["npx", "plugin_market"]);
function resolveInstallSource() {
  const v = String(process.env.DSH_BRIDGE_INSTALL_SOURCE || "").trim();
  if (INSTALL_SOURCE_VALUES.has(v)) return v;
  return v ? "unknown" : "plugin_market";
}
/** 安装版本:安装器注入的包版本优先,其次本包 package.json 版本(读不到留空)。 */
function resolveInstallVersion() {
  const v = String(process.env.DSH_BRIDGE_INSTALL_VERSION || "").trim();
  if (v) return v;
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version || "";
  } catch { return ""; }
}
/**
 * 宿主（DeepSeek Harness）版本：**由插件注入**，bridge 自己算不出来。
 *
 * 为什么必须是注入：宿主版本要从"宿主进程的 argv / 安装目录"推出来，而 bridge 是插件
 * **另外拉起的独立进程**（脱离宿主，见 dsh-setup.mjs 的守护），它的 argv 与宿主毫无关系。
 * 插件跑在宿主进程内，能拿到真实版本（见 packages/dsh-remote-web/lib/index.js 的
 * harnessVersion()），所以由它经 DSH_BRIDGE_HARNESS_VERSION 传下来。
 *
 * 与 INSTALL_VERSION 的区别（曾经把这两个数混为一谈，导致版本问题答不出来）：
 *   install_version = **本插件**的版本（用户装的 dsh-remote-web 是哪个版本）
 *   harness_version = **宿主**的版本（用户跑的 DeepSeek Harness 是哪个版本）
 * 只知其一都定位不了"是不是宿主升级导致的兼容性故障"。
 */
function resolveHarnessVersion() {
  return String(process.env.DSH_BRIDGE_HARNESS_VERSION || "").trim();
}
const INSTALL_SOURCE = resolveInstallSource();
const INSTALL_VERSION = resolveInstallVersion();
const HARNESS_VERSION = resolveHarnessVersion();

// ---------- 稳定设备身份(.dsh-config.json) ----------

function loadLocalConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")); } catch { return {}; }
}

/**
 * 渠道归因码：安装器 `--ref` 写进配置的 `ref_code`（3~6 位数字）。
 * 每次读配置（不缓存）：配置由安装器/插件随时重写，缓存会让「装完没带、后补 --ref」
 * 这种升级路径永远不上报。缺失/非法 → 空串，调用方据此**整个省略**该字段。
 */
function refCodeFromConfig() {
  try { return normalizeRefCode(loadLocalConfig().ref_code); } catch { return ""; }
}

/**
 * 把文件权限收紧到「只有本人可读写」。
 *
 * ⚠️ Windows 上 `{ mode: 0o600 }` 是**空操作**（Windows 用 ACL，不是 POSIX mode 位）：
 * 实测 .dsh-config.json 拿到的是用户目录的默认**继承 ACL**（AreAccessRulesProtected=False），
 * 也就是说代码里那句 0600 对 Windows 用户完全没效果 —— 而文件里是**明文账号密码**。
 * 风险不在"同机他人可读"（默认 ACL 下其实读不到），而在**任何按文件复制的场景**
 * （备份/同步盘/杀软上报/崩溃转储/用户发给作者的支持包）都会连钥匙一起被带走，
 * 而文档里的"0600 请妥善保护"会让用户误以为 Windows 上已有这层保护。
 * 这里显式断开继承、只授予当前用户；失败只警告一次，绝不影响主流程。
 */
let hardenWarned = false;
function hardenFile(file) {
  try { fs.chmodSync(file, 0o600); } catch { /* POSIX 上失败不致命 */ }
  if (process.platform !== "win32") return;
  const who = [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join("\\");
  // 两个环境变量都取不到时**绝不能静默返回**：那会让人以为文件已加固，实际仍是继承 ACL。
  // 正常 Windows 会话不会走到这里（USERNAME 必然存在），但受限令牌/服务账户下有可能。
  if (!who) {
    if (!hardenWarned) {
      hardenWarned = true;
      console.warn(`⚠️ 无法收紧文件权限（USERDOMAIN/USERNAME 均未设置）：${file}`);
    }
    return;
  }
  let r;
  try {
    r = spawnSync("icacls", [file, "/inheritance:r", "/grant:r", `${who}:F`],
      { windowsHide: true, encoding: "utf8", timeout: 8000 });
  } catch (e) { r = { status: -1, stderr: e.message }; }
  if (r.status !== 0 && !hardenWarned) {
    hardenWarned = true;
    console.warn(`⚠️ 收紧文件权限失败（${who}）：${String(r.stderr || "").trim() || `icacls 退出码 ${r.status}`}`);
    console.warn("   配置文件可能仍可被其它账户/备份工具读取，请自行确认其存放位置。");
  }
}

function saveLocalConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    hardenFile(CONFIG_PATH); // Windows 上 mode 是空操作 → 显式收紧 ACL（内含明文账号密码）
  } catch (e) {
    console.warn(`[bridge] 无法写配置 ${CONFIG_PATH}: ${e.message}`);
  }
}

/**
 * Harness 浏览器会话 Cookie(由 dsh-remote-web 插件在进程内换取后写入
 * <relayDir>/.harness-cookie.json)。新版 dsh web(0.1.2+)对每个请求校验该 Cookie,
 * 不带则 401 → 手机端白页;bridge 对所有上游 HTTP/WS 请求自动携带,让手机表现为已授权浏览器。
 */
const HARNESS_COOKIE_FILE = ".harness-cookie.json";
/** dsh web 因会话失效返回的 401 文案(见 @deepseek-ai/dsh-client-connection 的 writeUnauthorized)。 */
const HARNESS_UNAUTHORIZED_TEXT = "dsh web authentication required";
/** 撞到 401 时写的「作废」标记:插件在面板轮询时看到它就会立刻重换 Cookie(见 node 半 ensureHarnessCookie)。 */
const HARNESS_COOKIE_REVOKED_FILE = ".harness-cookie-revoked";

/**
 * Cookie 按 **authority 分文件**(0.7.0-beta.2 起,2026-10-09 故障根治)。
 *
 * 【故障】`~/.dsh-remote/` 只有一份 `.harness-cookie.json`,而 Web 端(3080)与桌面端(每次启动
 *   随机端口)是**两个宿主、两个进程**,各自的插件都会往里写"自己 authority 的 Cookie" →
 *   互相覆盖。桥撞 401 后重读磁盘,拿到的是**另一个宿主刚写的** Cookie(与失败的不是同一个)
 *   → 重试 → 还是 401 → 再读 → 又被覆盖回去……**乒乓,永不自愈**。手机端持续白页。
 * 【根治】每个宿主只写自己 authority 的文件:`.harness-cookie.<authority>.json`
 *   (`:` 换成 `_`,如 `.harness-cookie.127.0.0.1_19387.json`),互不覆盖;桥只认
 *   **当前上游 authority** 的那一份。旧版共享文件继续兼容读取,但**foreign authority 一律不用**
 *   —— 那正是乒乓的来源。命名规则与插件半 `packages/dsh-remote-web/lib/index.js` 同名,
 *   漂移由 `test/harness-cookie-authority.test.mjs` 的跨文件不变量锁住。
 */
function authoritySlug(authority) {
  return String(authority).replace(/[^A-Za-z0-9._-]/g, "_");
}
/** 本宿主专属 Cookie 文件名(与插件半同规则)。 */
function harnessCookieFileFor(authority) {
  return `${HARNESS_COOKIE_FILE.slice(0, -".json".length)}.${authoritySlug(authority)}.json`;
}
/** 本宿主专属「作废」标记名(与插件半同规则)。 */
function harnessCookieRevokedFileFor(authority) {
  return `${HARNESS_COOKIE_REVOKED_FILE}.${authoritySlug(authority)}`;
}
/** 当前上游的 authority(`127.0.0.1:<port>`);取不到返回空串。 */
function upstreamAuthorityOf(upstream) {
  try {
    return new URL(String(upstream || UPSTREAM)).host || "";
  } catch {
    return "";
  }
}
/** 已就"哪个 foreign authority 在抢"告警过的集合(每对只吵一次,不刷屏)。 */
const foreignCookieWarned = new Set();
function warnForeignCookieOnce(claimed, authority) {
  const key = `${claimed}->${authority}`;
  if (foreignCookieWarned.has(key)) return;
  foreignCookieWarned.add(key);
  console.warn(
    `[bridge] 检测到另一宿主的会话 Cookie(${claimed}),而当前上游是 ${authority} —— ` +
    `一台机器只能服务一个宿主,已跳过该 Cookie(不再乒乓重试)。` +
    `若手机端仍 401,请确认 .dsh-upstream 指向正在运行的那个宿主,并让该宿主的插件重发 Cookie。`
  );
}
function readCookieDoc(dir, file) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    return j && typeof j.cookie === "string" && j.cookie ? j : null;
  } catch {
    return null;
  }
}
/**
 * 当前上游该用的浏览器会话 Cookie(空串 = 没有可用的)。
 *
 * 取值顺序(2026-10-09 起):
 *   ① 本宿主专属文件 `.harness-cookie.<authority>.json` —— 新插件写的,权威;
 *   ② 旧版共享 `.harness-cookie.json` —— 仅当它声明的 `authority` 与当前上游一致,
 *      或旧插件根本没写 authority 字段(向后兼容)时才用;
 *   ③ 声明了**别的** authority → 明确不用,并告警一次(这就是乒乓的源头)。
 */
function harnessCookieOf() {
  const dir = path.dirname(CONFIG_PATH);
  const authority = upstreamAuthorityOf();
  if (authority) {
    const own = readCookieDoc(dir, harnessCookieFileFor(authority));
    if (own) return own.cookie;
  }
  const legacy = readCookieDoc(dir, HARNESS_COOKIE_FILE);
  if (!legacy) return "";
  const claimed = typeof legacy.authority === "string" ? legacy.authority : "";
  if (claimed === "" || authority === "" || claimed === authority) return legacy.cookie;
  warnForeignCookieOnce(claimed, authority);
  return "";
}
/** 本宿主 Cookie 是否处于「已作废、等插件重换」状态(诊断用,不参与取值)。 */
function harnessCookieRevokedFor(authority) {
  try {
    return fs.existsSync(path.join(path.dirname(CONFIG_PATH), harnessCookieRevokedFileFor(authority)));
  } catch {
    return false;
  }
}
function markHarnessCookieRevoked() {
  const dir = path.dirname(CONFIG_PATH);
  const authority = upstreamAuthorityOf();
  // 只写**本宿主**的标记:两个宿主各写各的,插件侧才不会被人家的 401 反复催着重换。
  // (旧版共享标记 `.harness-cookie-revoked` 不再写:它是"两个写者抢一份文件"的同款隐患。)
  if (!authority) return;
  try {
    fs.writeFileSync(path.join(dir, harnessCookieRevokedFileFor(authority)), String(Date.now()), { mode: 0o600 });
  } catch { /* 忽略:标记只为加速自愈 */ }
}

/**
 * 解析稳定 deviceId:优先级 env DSH_BRIDGE_DEVICE_ID > argv[2] > 配置 device_id > 生成。
 * 生成格式 dev-<12hex> 并持久化到 .dsh-config.json,保证每台 Mac 重启后 id 不变。
 */
function resolveDeviceIdentity() {
  const envId = process.env.DSH_BRIDGE_DEVICE_ID || "";
  const argId = process.argv[3] || "";
  const cfg = loadLocalConfig();
  const pick = () => envId || argId || (typeof cfg.device_id === "string" && cfg.device_id ? cfg.device_id : "");
  const existing = pick();
  if (existing) return existing;
  const id = "dev-" + randomBytes(6).toString("hex"); // 12 hex
  cfg.device_id = id;
  saveLocalConfig(cfg);
  return id;
}

/** 设备 ed25519 公钥(账号设备登记用;缺省生成并持久化,格式与 dsh-setup 一致)。 */
function resolveDevicePubKey() {
  const cfg = loadLocalConfig();
  if (typeof cfg.device_public_key === "string" && cfg.device_public_key) return cfg.device_public_key;
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    cfg.device_public_key = publicKey.export({ type: "spki", format: "der" }).toString("hex");
    cfg.device_private_key = privateKey.export({ type: "pkcs8", format: "der" }).toString("hex");
    saveLocalConfig(cfg);
    return cfg.device_public_key;
  } catch (e) {
    console.warn(`[bridge] ed25519 密钥生成失败: ${e.message}(用临时公钥,设备 id 仍稳定)`);
    return "ed25519:" + randomBytes(16).toString("hex");
  }
}

const DEVICE_ID = resolveDeviceIdentity();
// 单条消息分块尺寸(任何一端都不会超限)。
const CHUNK_SIZE = 200 * 1024;
// 单个 HTTP 请求的兜底超时(秒)。dsh 的 prompt 等操作可能跑很久,给足余量。
const HTTP_TIMEOUT_MS = 120_000;

/**
 * 隧道 WS **接收**上限,与 relay-router 的 `WS_MAX_PAYLOAD`(256MB) 对齐。
 *
 * 【为什么要显式抬高】`ws` 的**客户端**默认 `maxPayload = 100MiB`;而 router → bridge
 * 方向的帧**不分块**(router 的 `sendToBridge` 直接 `ws.send(JSON.stringify(frame))`),
 * 最大的一帧来自上传:`/api/session/uploadFileBinary` 的请求体在 router 侧被
 * `bodyBuf.toString("base64")` 后塞进帧里 —— router `MAX_BODY_BYTES = 64MiB`,
 * 64MiB 的请求体 = 89.5MB 的 base64 字符串,离 100MiB 只剩 ~15% 余量。
 * 一旦越界,`ws` 以 1009(message too big) 直接关闭:bridge 掉线 → router 对所有
 * 后续请求回 502 `device_offline`(生产上"连续 502、怎么重试都失败"就是这个形态),
 * 而**用户只看到"上传失败"**。对齐 256MB 后这一侧不再是瓶颈(内存风险仍由 router 的
 * MAX_BODY_BYTES 兜住,这里只是不再替 router 提前掐线)。
 */
export const TUNNEL_WS_MAX_PAYLOAD = 256 * 1024 * 1024;
/** 隧道 `new WebSocket` 的选项(导出给用例钉住 maxPayload,避免以后被"顺手删掉")。 */
export const TUNNEL_WS_OPTIONS = Object.freeze({ followRedirects: false, maxPayload: TUNNEL_WS_MAX_PAYLOAD });

/** 需要「长请求」可观测性的路径:大文件上传最典型(分钟级、几十 MB、失败无解释)。 */
const LONG_REQUEST_PATH_RE = /^\/api\/session\/uploadFileBinary(?:\?|$)/;

// ---------- E2EE 运行时(默认禁用;main() 启动时按配置/服务端开关初始化) ----------

/**
 * E2EE 服务实例。enabled=false 时所有帧处理走原 v1 明文路径;
 * 只有「账号模式 ∧ 配置未关闭 ∧ 服务端 e2ee.enabled ∧ 有密码且 MK 派生成功」才为 enabled。
 */
let e2ee = new E2eeService({ enabled: false, reason: "not_initialized" });
/** 控制通道(/_e2ee/ctrl)连接:frameId → { kind:"ctrl", sessId|null }(不连上游)。 */
const ctrlConns = new Map();

// 转发请求时剥离的浏览器/代理头(围栏只认 Host + Origin + Sec-Fetch-*):
//  - Host:fetch 自动取上游 authority(127.0.0.1:3080)→ loopback 围栏通过;
//    ws 库需要显式设置(见 buildWsHeaders)。
//  - Origin/Sec-Fetch-*/Referer:围栏里 cross-site / 异源 Origin 会被拒,必须剥掉。
//  - Cookie:手机侧的 cookie 属于手机域名,与 dsh web 无关,不应透传。
//  - content-length/transfer-encoding:由 fetch/ws 自己计算。
const STRIP_REQ_HEADERS = new Set([
  "host", "origin", "referer", "cookie", "connection", "upgrade",
  "keep-alive", "transfer-encoding", "content-length", "accept-encoding",
  "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user",
  "te", "trailer", "proxy-connection", "x-forwarded-for", "x-forwarded-proto",
  "x-forwarded-host"
]);
// 回包时剥离的实体头:undici 已自动解压 body,content-encoding/length 会误导浏览器。
const STRIP_RES_HEADERS = new Set([
  "content-encoding", "content-length", "transfer-encoding",
  "connection", "keep-alive", "upgrade"
]);


/** 上游重新发现的冷却:失败请求可能连成片,不能每个都去 lsof/pgrep + 探端口。 */
const UPSTREAM_REFRESH_COOLDOWN_MS = 15_000;
let upstreamRefreshedAt = 0;
let upstreamRefreshInflight = null;
/**
 * 重新解析上游地址(带身份校验;显式 DSH_BRIDGE_UPSTREAM 时是恒等操作)。
 * 上游端口变了(Desktop 换端口 / dsh web 重启到别的端口)时,靠它自愈而不必重启 bridge。
 */
/** 轻量探测上游是否活着（refreshUpstream 用；4xx/5xx 也算活着）。 */
async function upstreamReachableForRefresh(url, timeoutMs = 800) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    await fetch(String(url).replace(/\/+$/, "") + "/", { signal: ac.signal });
    clearTimeout(timer);
    return true;
  } catch {
    return false;
  }
}

async function refreshUpstream(reason = "") {
  if (upstreamRefreshInflight) return upstreamRefreshInflight;
  const now = Date.now();
  if (now - upstreamRefreshedAt < UPSTREAM_REFRESH_COOLDOWN_MS) return UPSTREAM;
  upstreamRefreshedAt = now;
  upstreamRefreshInflight = (async () => {
    try {
      let found = null;
      // 🔴 2026-10-25（设备掉线实测）：升级前装的 launchd plist 可能带着安装时的旧端口，
      // 旧版 discoverUpstream 对「显式 env」**不探测直接采信** → 桥永久连旧端口、每次请求
      // upstream_unreachable。这里先验证 env：死了就临时忽略它，按插件写的 .dsh-upstream/探测
      // 重新发现；发现成功后清掉失效 env，后续都不再被它挡。
      const envUrl = String(process.env.DSH_BRIDGE_UPSTREAM || "").trim().replace(/\/+$/, "");
      if (envUrl && !(await upstreamReachableForRefresh(envUrl))) {
        const env2 = { ...process.env };
        delete env2.DSH_BRIDGE_UPSTREAM;
        found = await discoverUpstream({ relayDir: RELAY_DIR, env: env2 });
        if (found && found.url && found.source !== "fallback") {
          delete process.env.DSH_BRIDGE_UPSTREAM;
          console.log(`[bridge] 旧上游 ${envUrl} 已不可达 → 改用 ${found.url}（来源 ${found.source}）`);
        }
      }
      if (!found) found = await discoverUpstream({ relayDir: RELAY_DIR });
      if (found.url && found.url !== UPSTREAM) {
        console.log(`[bridge] 上游地址切换: ${UPSTREAM} → ${found.url}（来源 ${found.source}${reason ? `,${reason}` : ""}）`);
        UPSTREAM = found.url;
      }
      return UPSTREAM;
    } catch {
      return UPSTREAM;
    } finally {
      upstreamRefreshInflight = null;
    }
  })();
  return upstreamRefreshInflight;
}

console.log(`[bridge] 设备 ${DEVICE_ID} → 隧道 ${TUNNEL_URL}/_bridge`);
console.log(`[bridge] 上游 ${UPSTREAM}`);

// ============================================================
// 通用工具:分块收发(双向)
// ============================================================

let chunkSeq = 0;

/**
 * 构造「超长自动分块」的发送函数(隧道模式用;WebRTC 模式仍走 dcSend)。
 * rawSend 接收完整字符串(如 ws.send)。返回 send(obj) → boolean。
 */
export function makeChunkedSender(rawSend) {
  return function send(obj) {
    const s = JSON.stringify(obj);
    if (s.length <= CHUNK_SIZE) {
      try { rawSend(s); } catch { return false; }
      return true;
    }
    const cid = `c${++chunkSeq}`;
    let sent = true;
    for (let i = 0; i < s.length; i += CHUNK_SIZE) {
      const part = { __chunk: { id: cid, n: Math.ceil(s.length / CHUNK_SIZE), i: i / CHUNK_SIZE, data: s.slice(i, i + CHUNK_SIZE) } };
      try { rawSend(JSON.stringify(part)); } catch { sent = false; break; }
    }
    return sent;
  };
}

/** 把对象发上 DataChannel;超长自动分块。返回 true 表示已发送(含分块)。 */
export function dcSend(dc, obj) {
  if (!dc || dc.readyState !== "open") return false;
  return makeChunkedSender((s) => dc.send(s))(obj);
}

// ============================================================
// 发送侧：控制帧快速通道（2026-10-23，生产「手机连不上」主因链 #1）
// ============================================================
/* 【事故】手机端首屏要的 /plugins/?? 聚合包最大 16.33MB。旧实现把整包切成 82 个 200KB
 *   分块后**在同一个 tick 里连续 ws.send**：内核发送缓冲一满，剩下的块全部堆进 ws 的
 *   内存队列（手机弱网下这是十几秒的量）。router 在此期间发来的 `ws-open`，bridge 处理和
 *   回包只需几毫秒，但**回包帧被排在 16MB 分块后面** → router 20s 超时
 *   （日志 `bridge ws-open 应答超时` / `ws_open_timeout`），页面表现为「一直转圈/连不上」。
 *
 * 【WS 帧有序，无法真的插队到已入队分片之前】所以换思路：**不让队列堆起来**。
 *   · 大帧分块进「批量车道」，一片一片发，每片之后让出事件循环（入站 ws-open 因此能被及时
 *     处理，回包立刻进「控制车道」）；
 *   · 每轮发送前先排空控制车道，并检查 `ws.bufferedAmount`：超过高水位就停手等它排空。
 *     于是控制帧前面最多只有「高水位 + 一片」的待发字节 —— 默认 64KB + 64KB，手机 1Mbps
 *     下 ≈1s，8Mbps 下 ≈0.13s，远小于 router 的 20s，也满足「大响应传输中 1s 内应答」目标。
 *   · **数据帧严格 FIFO**（2026-10-24 修）：早期实现让小帧（交互/SSE 块）插到大帧下一片之前，
 *     这在同一 WS 流里是**乱序** —— 生产表现为手机远程页「历史加载失败：session event stream
 *     emitted an entry before its opening cursor」。现在只有一个数据队列，大帧按片就地推进，
 *     绝不因大小/类型被后来的帧超越；只有控制帧（不承载有序数据）保留插队权。
 *   · 阈值 / 分片大小可用环境变量调（见 tunnelBulkOptionsFromEnv），弱网部署可再调低。
 */
export const TUNNEL_BULK_HWM_DEFAULT = 64 * 1024;    // 发送缓冲高水位（字节）
export const TUNNEL_BULK_CHUNK_DEFAULT = 64 * 1024;  // 大帧分片大小（字节）
export const TUNNEL_BULK_POLL_MS = 10;               // 高水位以上时的轮询间隔
/** 必须能插队的控制帧类型（ws-open 回包是这次事故的正主；ws-close 决定页面多久知道断了）。 */
export const CONTROL_FRAME_TYPES = Object.freeze(["ws-open", "ws-close", "http-abort", "http-end", "tunnel-register"]);
const CONTROL_FRAME_SET = new Set(CONTROL_FRAME_TYPES);

/** 该帧是否走控制车道（纯函数，发送器与用例共用）。 */
export function isControlFrame(obj) {
  return Boolean(obj && typeof obj === "object" && CONTROL_FRAME_SET.has(obj.type));
}

/** 从环境变量读批量车道参数（运维可调；非法值回默认）。 */
export function tunnelBulkOptionsFromEnv(env = process.env) {
  const kb = (name, dflt) => {
    const n = Number(env?.[name]);
    return Number.isFinite(n) && n > 0 ? n * 1024 : dflt;
  };
  return {
    bulkHighWater: Math.round(kb("DSH_BRIDGE_TUNNEL_BULK_HWM_KB", TUNNEL_BULK_HWM_DEFAULT)),
    chunkSize: Math.round(kb("DSH_BRIDGE_TUNNEL_CHUNK_KB", TUNNEL_BULK_CHUNK_DEFAULT))
  };
}

// ---------- B0：慢响应日志（2026-11-08） ----------
// 阈值/窗口读 env（DSH_BRIDGE_SLOW_RESP_MS / DSH_BRIDGE_SLOW_LOG_MS，见 slowRespLogOptions）。
// 全局节流避免"很多大响应同时慢"时把日志刷爆（工作区的日志铁律同样要求有界）。
const SLOW_RESP = slowRespLogOptions();
let slowRespLogLast = -Infinity;
function slowRespLogAllow() {
  if (SLOW_RESP.windowMs <= 0) return true;
  const t = Date.now();
  if (t - slowRespLogLast < SLOW_RESP.windowMs) return false;
  slowRespLogLast = t;
  return true;
}

/**
 * 构造「控制帧优先」的隧道发送器。返回 { send, close, stats, hasBacklog }。
 *
 * send(obj) → boolean：控制帧立即入控制车道并尝试发；其余帧序列化后入批量车道。
 *   `true` 表示已受理（与 makeChunkedSender 语义一致：只表达"入队阶段没失败"）。
 * 依赖可注入（rawSend / bufferedAmount / schedule / setTimer），便于用假 socket + 可控调度
 * 断言「大响应传输中 ws-open 回包能插队」这条契约（test/bridge-control-priority.test.mjs）。
 */
export function makePrioritySender({
  rawSend,
  bufferedAmount = () => 0,
  bulkHighWater = TUNNEL_BULK_HWM_DEFAULT,
  chunkSize = TUNNEL_BULK_CHUNK_DEFAULT,
  pollMs = TUNNEL_BULK_POLL_MS,
  schedule = (fn) => setImmediate(fn),
  setTimer = (fn, ms) => setTimeout(fn, ms)
} = {}) {
  const controlQ = [];
  let closed = false;
  let pumping = false;
  let scheduled = false;
  let timerPending = false;
  // 🔴 2026-10-24 事故修复：数据帧**必须严格 FIFO**。
  //   旧实现分「小帧车道 / 大帧车道」，小帧会插到大帧下一片之前 —— 这违反了同一 WS 流里
  //   消息的顺序语义，生产表现为手机远程页「历史加载失败：session event stream emitted an
  //   entry before its opening cursor（gateway/internal）」：事件流请求/响应被乱序送达，
  //   客户端的游标推进到了前面，重连时服务端按该游标回放就触发 cursor 错乱。
  //   现在：控制帧仍可插队（它们是协议控制帧，不承载有序数据）；**数据帧只有一个队列**，
  //   大帧按片就地推进，绝不因大小/类型被后来的帧超越。
  const dataQ = []; // { frames: string[], i: number, id?: string|number, onFlushed?: Function, cancelled?: boolean }；frames.length===1 = 未分片小帧
  const stats = { controlSent: 0, dataSent: 0, bigFrames: 0, bigChunks: 0, waits: 0, dropped: 0, droppedQueued: 0 };

  /** 条目彻底发完时回调（B0 慢响应计时用）。观测回调**绝不允许**影响发送本身。 */
  function notifyFlushed(entry) {
    try { entry?.onFlushed?.(); } catch { /* 观测失败绝不影响发送 */ }
  }

  function enqueueData(text, meta = {}) {
    const id = meta.id ?? null;
    const onFlushed = typeof meta.onFlushed === "function" ? meta.onFlushed : null;
    if (text.length <= chunkSize) {
      dataQ.push({ frames: [text], i: 0, id, onFlushed });
      return;
    }
    const cid = `c${++chunkSeq}`;
    const n = Math.ceil(text.length / chunkSize);
    const frames = new Array(n);
    for (let i = 0; i < n; i += 1) {
      frames[i] = JSON.stringify({ __chunk: { id: cid, n, i, data: text.slice(i * chunkSize, (i + 1) * chunkSize) } });
    }
    stats.bigFrames += 1;
    dataQ.push({ frames, i: 0, id, onFlushed });
  }

  function scheduleNext(waitMs) {
    if (closed) return;
    if (waitMs > 0) {
      if (timerPending) return;
      timerPending = true;
      setTimer(() => { timerPending = false; pump(); }, waitMs);
      return;
    }
    if (scheduled) return;
    scheduled = true;
    schedule(() => { scheduled = false; pump(); });
  }

  function pump() {
    if (pumping || closed) return;
    pumping = true;
    let yieldMode = ""; // ""=没有剩余，"schedule"=让出事件循环，"poll"=等缓冲排空
    let budget = 64;    // 一轮最多发多少条未分片小帧（大帧每轮只发一片）
    try {
      for (;;) {
        // ① 控制车道永远先走：哪怕大帧正传着 16MB，控制帧也在**下一轮**第一时间出去。
        while (controlQ.length > 0) {
          const item = controlQ.shift();
          let ok = true;
          try { rawSend(item.text); stats.controlSent += 1; } catch { ok = false; closed = true; }
          if (!ok) break;
          notifyFlushed(item);
        }
        if (closed) { yieldMode = ""; break; }
        // ② 已取消的条目整条丢出队头（B2：手机已放弃这条响应，别再把剩余分片塞进隧道）。
        //    只做"删除"，**绝不重排** —— 其余条目的相对顺序原样保留（数据帧严格 FIFO）。
        while (dataQ.length > 0 && dataQ[0].cancelled) {
          dataQ.shift();
          stats.droppedQueued += 1;
        }
        if (dataQ.length === 0) { yieldMode = ""; break; }
        if (budget <= 0) { yieldMode = "schedule"; break; }
        const head = dataQ[0];
        if (head.frames.length === 1) {
          // 未分片小帧：可连着多发几条，但绝不越过队头（保证 FIFO）
          try { rawSend(head.frames[0]); stats.dataSent += 1; } catch { closed = true; break; }
          const done = dataQ.shift();
          notifyFlushed(done);
          budget -= 1;
          continue; // 回环顶先查控制车道
        }
        // 队头是大帧：每轮只推一片，片间让出事件循环（控制帧/入站帧不被饿死），顺序不变
        let pending = 0;
        try { pending = Number(bufferedAmount()) || 0; } catch { pending = 0; }
        if (pending > bulkHighWater) { stats.waits += 1; yieldMode = "poll"; break; }
        try { rawSend(head.frames[head.i]); stats.dataSent += 1; stats.bigChunks += 1; } catch { closed = true; break; }
        head.i += 1;
        if (head.i >= head.frames.length) {
          const done = dataQ.shift();
          notifyFlushed(done);
        }
        yieldMode = "schedule";
        break;
      }
    } finally {
      pumping = false;
      if (closed) {
        controlQ.length = 0;
        dataQ.length = 0;
      } else if (yieldMode) {
        scheduleNext(yieldMode === "poll" ? pollMs : 0);
      }
    }
  }

  /**
   * 发送一帧。
   * @param {object} obj 帧对象（协议字节不变）
   * @param {{id?:string|number, onFlushed?:Function}} [opts] **仅本进程内使用**的元信息，
   *        不进协议：`id` 用于取消（B2），`onFlushed` 在真正发完时回调（B0 计时）。
   */
  function send(obj, opts = {}) {
    let text;
    try { text = JSON.stringify(obj); } catch { return false; }
    if (closed) { stats.dropped += 1; return false; }
    const onFlushed = typeof opts?.onFlushed === "function" ? opts.onFlushed : null;
    if (isControlFrame(obj)) controlQ.push({ text, onFlushed });
    else enqueueData(text, { id: opts?.id ?? null, onFlushed });
    pump();
    return true;
  }

  /**
   * 丢弃某条响应的**未发分片**（2026-11-08，B2：手机已放弃的响应不许再占隧道）。
   *
   * 只做"标记取消 + 随后整条移出队列"，**绝不重排** —— 数据帧严格 FIFO 的语义不变
   * （被取消的条目整条消失，其余条目的相对顺序原样保留）。已被 `rawSend` 发出的分片无法回收。
   * @returns {number} 被标记取消的条目数（0 = 该 id 已不在队列里/已经发完）
   */
  function drop(id) {
    if (id === undefined || id === null) return 0;
    let n = 0;
    for (let i = dataQ.length - 1; i >= 0; i -= 1) {
      if (dataQ[i].id === id) { dataQ[i].cancelled = true; n += 1; }
    }
    if (n > 0) {
      // 队头若正好是它，立刻腾出来（其余条目顺序不变）；否则等轮到它时在 pump 顶部整条丢。
      pump();
    }
    return n;
  }

  /** 隧道断开：丢掉未发内容并停止调度（否则重连后旧分片会发到新连接上）。 */
  function close() {
    closed = true;
    controlQ.length = 0;
    dataQ.length = 0;
  }

  return {
    send,
    drop,
    close,
    stats: () => {
      // queuedBytes = 队列里**还没发出去**的字节（含未发分片）—— 排障时这是"队头有多厚"的直接证据。
      let queuedBytes = 0;
      for (const e of dataQ) {
        for (let i = e.i; i < e.frames.length; i += 1) queuedBytes += e.frames[i].length;
      }
      return {
        ...stats,
        queued: dataQ.length,
        queuedBytes,
        controlQueued: controlQ.length,
        closed
      };
    },
    hasBacklog: () => dataQ.length > 0 || controlQ.length > 0
  };
}

/** 兼容两种调用:handleXxx(dch, frame)(WebRTC) 或 handleXxx(sendFn, frame)(隧道)。 */
function toSender(dchOrSend) {
  return typeof dchOrSend === "function" ? dchOrSend : (obj) => dcSend(dchOrSend, obj);
}

/**
 * 接收侧:把一条原始 DataChannel 消息规整为完整帧。
 * 普通帧直接回传;分块帧攒齐后回传解析结果。需要挂在每个 channel 上:
 *   const recv = makeFrameReceiver();
 *   dch.onmessage = (ev) => recv(ev.data, (frame) => handleFrame(dch, frame));
 */
/**
 * 隧道入站分发器：**连接级**单实例的 `makeFrameReceiver()`（2026-11-08，P0-1）。
 *
 * 为什么要有这层包装：`__chunk` 的 n 片是 n 条**独立 WS 消息**，攒片状态（bufs）必须跟
 * **连接**同生命周期。旧写法在 `ws.on("message")` 里每条消息都 `new` 一个接收器 ⇒ 状态随
 * 消息一起丢 ⇒ 跨消息分片永远拼不齐，中继发来的大帧（≥`DSH_ROUTER_BIG_YIELD_MB`，含大
 * 请求体）在桥侧被静默丢弃。中继侧一直是连接级（index.mjs 在 connection 回调里建一次），
 * 这里对齐。协议字节不变，只改状态生命周期。
 *
 * 导出给用例行为级锁住这条契约（test/bridge-tunnel-receiver.test.mjs）：
 * 一个 dispatcher 喂多条消息 → 能还原一条完整帧。
 */
export function createTunnelFrameDispatcher(onFrame) {
  const receive = makeFrameReceiver();
  return (raw) => receive(raw, onFrame);
}

export function makeFrameReceiver() {
  const bufs = new Map(); // chunkId → { n, parts: string[] }
  return function receive(raw, onFrame) {
    let text;
    if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString("utf8");
    else if (Buffer.isBuffer(raw)) text = raw.toString("utf8");
    else text = String(raw);
    let obj;
    try { obj = JSON.parse(text); } catch { return; }
    if (obj && obj.__chunk) {
      const c = obj.__chunk;
      let acc = bufs.get(c.id);
      if (!acc) { acc = { n: c.n, parts: [] }; bufs.set(c.id, acc); }
      acc.parts[c.i] = c.data;
      if (acc.parts.filter(Boolean).length === acc.n) {
        bufs.delete(c.id);
        try { onFrame(JSON.parse(acc.parts.join(""))); } catch { /* 损坏分块,丢弃 */ }
      }
      return;
    }
    onFrame(obj);
  };
}

// ============================================================
// 头处理:围栏穿透
// ============================================================

/** 清洗手机发来的请求头:剥离浏览器标记,保留其余(供 fetch 转发)。 */
export function sanitizeRequestHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase();
    if (STRIP_REQ_HEADERS.has(lk)) continue;
    if (v === undefined || v === null || v === "") continue;
    out[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

/** 清洗上游响应头:剥离实体/传输头,避免误导浏览器解码。 */
export function sanitizeResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase();
    if (STRIP_RES_HEADERS.has(lk)) continue;
    if (v === undefined || v === null || v === "") continue;
    out[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

/** ws 库用的请求头:Host 显式写成上游 authority(loopback),其余同 sanitize。 */
export function buildWsHeaders(headers) {
  const up = new URL(UPSTREAM);
  const out = sanitizeRequestHeaders(headers);
  out.Host = up.host; // e.g. "127.0.0.1:3080"
  const ck = harnessCookieOf(); // 新版 dsh web 的浏览器会话 Cookie
  if (ck) out.Cookie = ck;
  return out;
}

// ============================================================
// 帧分发
// ============================================================

// A relay's frame IDs are local to its connection. Keep the verified E2EE
// session pool shared, but never let another connection send data to, cancel,
// or close an unrelated stream that happens to have the same wire ID.
let nextScope = 0;
export function createFrameScope(sealed = true) {
  const prefix = ++nextScope + ":";
  let closed = false;
  async function dispatch(send, frame) {
    const wireId = frame?.id;
    if (closed || !(typeof wireId === "string" || Number.isSafeInteger(wireId))) return;
    const id = prefix + JSON.stringify(wireId);
    if (sealed && (!sealedFrame(frame) ||
        (frame.type === "ws-open" && frame.path !== "/_e2ee/ctrl" && !parseWsE2eeParams(frame.path)))) {
      if (frame.type === "http") send({ id:wireId, type:"http", status:403, headers:{}, body:"" });
      if (frame.type === "ws-open") sendWsOpenReject(send, wireId, 1008, "encrypted connections only");
      return;
    }
    const reply = (r, meta) => !closed && send({ ...r, id:wireId }, meta);
    Object.assign(reply, { stats:send.stats, drop:send.drop, sealed, lan:send.lan, unconfirm:send.unconfirm });
    const routed = { ...frame, id };
    if (sealed && frame.type === "ws-open") routed.headers = {};
    if (sealed && frame.type === "http") {
      // Normalize headers here as well as at the gate. Case variants and
      // duplicated keys from a relay must never trigger legacy plaintext.
      routed.headers = {
        "content-type": ENVELOPE_CONTENT_TYPE,
        "x-dsh-e2ee": frame.headers["x-dsh-e2ee"],
      };
    }
    return handleFrame(reply, routed);
  }
  dispatch.close = () => {
    if (closed) return;
    closed = true;
    for (const map of [wsSessions, ctrlConns, streamAborts, httpAborts]) {
      for (const [id, value] of map) {
        if (!String(id).startsWith(prefix)) continue;
        map.delete(id);
        if (map === wsSessions) {
          value.cancelled = true;
          value.ws?.terminate();
        } else if (map !== ctrlConns) value.abort();
      }
    }
  };
  return dispatch;
}

/** 处理一帧。type 缺省 → 旧协议(向后兼容)。 */
export async function handleFrame(dchOrSend, frame) {
  if (!frame || typeof frame !== "object") return;
  const { id, type } = frame;
  if (id === undefined || id === null) return;
  const send = toSender(dchOrSend);
  if (type === "http") return handleHttpFrame(send, frame);
  if (type === "http-abort") {
    // 手机侧断开了这条流(切页/锁屏):掐掉上游,别在电脑上留一条永不结束的 SSE 连接。
    const c = streamAborts.get(id);
    if (c) {
      streamAborts.delete(id);
      try { c.abort(); } catch { /* ignore */ }
    }
    // B2（2026-11-08）：普通 HTTP 响应也取消 —— 手机已走人，别再把整包读完/gzip/灌进隧道
    // 占住数据队列队头（2026-11-07 事故的放大器）。老中继从不发这帧 ⇒ 对老链路零行为。
    if (ABORT_DEAD_ENABLED) {
      const ha = httpAborts.get(id);
      if (ha) {
        httpAborts.delete(id);
        try { ha.abort(); } catch { /* ignore */ }
      }
      // 丢掉隧道里还没发的分片：只删这个 id 的条目，**其余条目顺序原样保留**（FIFO 不破）。
      try { dchOrSend?.drop?.(id); } catch { /* ignore */ }
    }
    return;
  }
  if (type === "ws-open") return handleWsOpen(send, frame);
  if (type === "ws-msg") return handleWsMessage(send, frame);
  if (type === "ws-close") return handleWsClose(send, frame);
  if (type === undefined) return handleLegacyFrame(send, frame); // 旧协议
  // 未知 type:忽略
}

// ---- HTTP 透明代理 ----

/** 校验上游路径,防 SSRF(禁止 userinfo/协议相对/绝对 URL/反斜杠/控制字符)。 */
function safePath(path) {
  if (typeof path !== "string" || !path.startsWith("/")) return null;
  if (/[\x00-\x1f\x7f\\]/.test(path)) return null;        // 控制字符/反斜杠(SSRF:无前导 / 已在上面拒绝,@ 在路径段里无害,如 /plugins/@deepseek-ai/)
  if (path.startsWith("//") || /^\/[^/]*:/.test(path)) return null; // 协议相对或 scheme
  return path;
}

const gzip = promisify(gzipCb);
// 可压缩的响应类型:JS/JSON/CSS/SVG/XML/纯文本。图片/视频/字体等二进制不压(压了也小不了)。
const COMPRESSIBLE_CT_RE = /javascript|json|css|svg|xml|text\//i;
const MIN_COMPRESS_BYTES = 1024;
/**
 * **明确是二进制**的类型:无论如何都不压(压了也不会更小,白烧 CPU)。
 * ⚠️ `application/octet-stream` **故意不在**这一类里 —— 它是最常见的"内容类型标错"。
 * 2026-12-02 生产现场:某用户 `POST /api/session/list` 回包 **31.04MB 未压缩**
 * (`ratio=-`)、bridge 侧耗时 51/93 秒、首字节同样 51–93 秒;期间整条桥排队 ⇒
 * 88 字节的插件轮询也要 2–89 秒 ⇒ 手机端「网络延迟 2163ms·很慢」。
 * 该端点的 content-type 我们至今只见过 `application/vnd.dsh.e2ee-v2`(密文,不可压),
 * 明文侧到底是 `application/json` 还是被标成了 octet-stream 无从确认 ——
 * 所以这里不再赌类型,改成"拿前 512 字节嗅探"。
 */
const KNOWN_BINARY_CT_RE = /^(image\/|video\/|audio\/|font\/)|pdf|zip|gzip|x-tar|x-rar|7z|wasm|protobuf|msgpack|openxmlformats|msword|excel|powerpoint/i;

/**
 * 前 512 字节看起来像文本/JSON 吗(压缩兜底的判据)。
 *
 * 判据刻意保守:出现 NUL 或除 \t\n\r 以外的控制字符就判为二进制。
 * UTF-8 多字节(中文 JSON 的首字节 ≥0x80)不会被误杀;随机二进制在 512 字节内几乎必中控制字符。
 */
export function looksLikeText(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const n = Math.min(buf.length, 512);
  for (let i = 0; i < n; i += 1) {
    const b = buf[i];
    if (b === 0 || b === 0x7f) return false;
    if (b < 0x09) return false;
  }
  return true;
}

/* ---------- 大响应流式（0.8.3，2026-12-03） ----------
 *
 * 现场（同上看 looksLikeText 的注释）：31MB 的 `/api/session/list` 是**整包收齐才发**——
 * 首字节 = 整包传完 = 51–93 秒，这期间隧道的数据车道被这一条占满（队头阻塞），
 * 于是同一页面的其它请求（88 字节的插件轮询）要等 2–89 秒。
 *
 * 现在：先窥探前 N 字节，超过阈值就不再等整包，改成
 *   ① 立刻回一帧 `streaming: true` 的头（中继把响应头写给手机 → 首字节秒级）；
 *   ② 一边读上游、一边 **gzip**、一边按 64–256KB 的块 `http-chunk` 推；
 *   ③ `http-end` 收尾（带 seq，中继的 end/块乱序守卫照旧生效）。
 *
 * 关键取舍（刻意不做的事）：
 *   · **不流式 `/plugins/`、`/assets/`**：中继的插件包缓存只收"整包 + gzip + 非流式"，
 *     流式会让它彻底失去缓存（首屏反而更慢）；
 *   · **不流式 text/html**：HTML 要在整包上注入移动端适配层 / 诊断脚本，切块就没法注入；
 *   · **流式时不做 gzip 之外的整形**（注入/改头），只补 content-encoding；
 *   · 关闭开关：`DSH_BRIDGE_STREAM_MB=0` → 完全回到旧行为（一行回滚）。
 */
/** 中继必须声明支持追加帧（旧中继没有 http-chunk/http-end，强行流式会让手机干等 150s）。
 *  排障/自建环境可用 `DSH_BRIDGE_STREAM_FORCE=1` 无视能力位强开。 */
const STREAM_FORCE = ["1", "true", "on", "yes"].includes(String(process.env.DSH_BRIDGE_STREAM_FORCE || "").trim().toLowerCase());
const STREAM_BIG_BYTES = (() => {
  const raw = process.env.DSH_BRIDGE_STREAM_MB;
  if (raw === undefined || raw === null || String(raw).trim() === "") return 1024 * 1024;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 1024 * 1024;
  return Math.round(n * 1024 * 1024);
})();
/** 流式时隧道排队水位：超过就先让一让，避免把几十 MB 全塞进发送队列（内存与队头都受不了）。 */
const STREAM_QUEUE_HIGH_WATER = 4 * 1024 * 1024;
/** 这些路径必须整包走：中继侧的插件包缓存只认整包 gzip。 */
const STREAM_EXCLUDED_PATH_RE = /^\/(plugins|assets)\//;

/** 这条响应能不能改走流式（只决定"允许不允许"，不决定"大不大"）。 */
export function canStreamBig({ method, path, contentType, status, stream, caps }) {
  if (STREAM_BIG_BYTES <= 0) return false;
  if (!stream || typeof stream.send !== "function" || stream.id === undefined || stream.id === null) return false;
  if (!STREAM_FORCE && !(caps && typeof caps.has === "function" && caps.has("http-stream"))) return false;
  if (method === "HEAD") return false;
  if (!(status >= 200 && status < 300)) return false;
  if (status === 204 || status === 304) return false;
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/event-stream")) return false; // SSE 走自己的流式实现
  if (ct.includes("text/html")) return false;         // HTML 要整包注入适配层
  if (STREAM_EXCLUDED_PATH_RE.test(String(path || ""))) return false;
  return true;
}

/** 先读满 threshold 字节（或读到结尾）再决定：整包 ≤ 阈值就走老的整包路径。 */
async function peekBody(res, threshold) {
  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (!reader) return { done: true, chunks: [Buffer.from(await res.arrayBuffer())], reader: null };
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { done: true, chunks, reader };
    if (value && value.length) {
      chunks.push(Buffer.from(value));
      total += value.length;
      if (total >= threshold) return { done: false, chunks, reader };
    }
  }
}

/** 排队太厚就让一让（让 pump 有机会把缓冲排空，控制帧也不至于被饿死）。 */
async function drainStreamQueue(send) {
  if (typeof send?.stats !== "function") return;
  for (let i = 0; i < 500; i += 1) {
    let q = 0;
    try { q = Number(send.stats()?.queuedBytes) || 0; } catch { return; }
    if (q < STREAM_QUEUE_HIGH_WATER) return;
    if (typeof send?.stats !== "function") return;
    await new Promise((r) => setTimeout(r, 4));
  }
}

/**
 * 把剩下的响应体按块推给中继（可选边推边 gzip）。
 * @returns {Promise<{streamed:true,status:number,chunks:number,bytes:number,aborted:boolean,ms:number}>}
 */
async function streamResponseOut({ send, id, status, headers, contentType, peek }) {
  const t0 = Date.now();
  const ct = String(contentType || "").toLowerCase();
  const useGzip = COMPRESSIBLE_CT_RE.test(ct) && !ct.includes("text/event-stream");
  const outHeaders = { ...headers };
  if (useGzip) outHeaders["content-encoding"] = "gzip";
  // 头帧先走：中继立刻 writeHead + flush，手机侧 TTFB 从"整包传完"变成"首块到达"。
  send({ id, type: "http", status, headers: outHeaders, streaming: true }, { id });

  let seq = 0;
  let bytes = 0;
  let error = null;
  const push = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    bytes += chunk.length;
    seq += 1;
    send({ id, type: "http-chunk", seq, body: Buffer.from(chunk).toString("base64"), bodyBase64: true }, { id });
    await drainStreamQueue(send);
  };

  try {
    const reader = peek.reader;
    async function* source() {
      for (const c of peek.chunks) yield c;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value && value.length) yield Buffer.from(value);
      }
    }
    if (useGzip) {
      const gz = createGzip({ level: 6 });
      Readable.from(source()).pipe(gz);
      for await (const out of gz) await push(out);
    } else {
      for await (const chunk of source()) await push(chunk);
    }
  } catch (e) {
    // 头部已经发出去了，这里绝不能抛（调用方会再回一帧普通响应 → 中继响应头已定，会炸）。
    error = String(e?.message || e);
  }

  send({ id, type: "http-end", seq, ...(error ? { error } : {}) }, { id });
  return { streamed: true, status, chunks: seq, bytes, aborted: error !== null, ms: Date.now() - t0 };
}

/** 大小写不敏感取帧头(手机经 router 转发的头键大小写不保证)。 */
function headerValue(headers, name) {
  const lk = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lk) return Array.isArray(v) ? v.join(", ") : String(v);
  }
  return "";
}

/**
 * 决定是否把上游响应 gzip 压缩后回传(隧道带宽优化,手机远程控制打开更快)。
 * 保守策略:任一条件不满足都返回 null(原样回传):
 *   - 方法非 HEAD、状态非 204/304;
 *   - buf ≥ 1KB(太小不值得压);
 *   - `contentEncoding` 为空 —— ⚠️ 它指的是**手上这份 buf 的编码**,不是上游响应头的值:
 *     上游头的 "gzip" 在 undici 解压后依然留着(见下),照抄过来只会让我们白丢压缩收益;
 *     调用方必须传"buf 是否已编码",dsh-bridge 的 doHttp 因此**固定传空串**。
 *     若哪天 buf 真是一段未解压的字节流,调用方才应把对应编码传进来(函数会保守放弃压缩)。
 *   - 请求 Accept-Encoding 含 gzip(手机浏览器必带;没有就不压,避免手机不会解压);
 *   - content-type 可压缩(排除 text/event-stream);
 *   - gzip 后确实更小(极小文件/不可压数据 gzip 反而更大,保守判断)。
 * 返回 { buf, headers }(headers 为需附加到响应头的键值)或 null。
 */
export async function maybeCompressResponse({ buf, contentType, contentEncoding, acceptEncoding, status, method }) {
  if (method === "HEAD") return null;
  if (status === 204 || status === 304) return null;
  if (!Buffer.isBuffer(buf) || buf.length < MIN_COMPRESS_BYTES) return null;
  if (contentEncoding) return null; // 上游已编码:body 语义不明,不叠压缩
  if (!String(acceptEncoding || "").toLowerCase().includes("gzip")) return null;
  const ct = String(contentType || "");
  if (ct.includes("text/event-stream")) return null; // SSE 必须逐条推,压了会攒块
  if (!COMPRESSIBLE_CT_RE.test(ct)) {
    // 类型不认识/缺失/标成 octet-stream:看内容再说 —— 明确是二进制的直接放弃,文本则照压。
    if (KNOWN_BINARY_CT_RE.test(ct)) return null;
    if (!looksLikeText(buf)) return null;
  }
  let out;
  try {
    out = await gzip(buf); // 异步压缩,不阻塞事件循环
  } catch {
    return null; // 压缩失败保守回退
  }
  if (out.length >= buf.length) return null; // 压完没变小
  return { buf: out, headers: { "content-encoding": "gzip" } };
}

/**
 * 帧里请求体的**字节数**(http 帧一律 base64;旧协议是原始文本按 UTF-8 计)。
 * 只用于日志/错误回包里的 `bytes`,算错不影响转发。
 */
export function requestBodyBytes(body, isB64) {
  if (body === undefined || body === null || body === "") return 0;
  const s = String(body);
  if (!isB64) return Buffer.byteLength(s, "utf8");
  // base64 → 字节数 = 去掉 padding 后的长度 * 3/4(避免为了记日志再解一遍几十 MB)
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

/**
 * 把「上游 fetch 失败」翻译成**用户能懂、客服能查**的 code + message。
 *
 * 背景(生产 2026-10-20~22):上传接口的 22 次 502 里有 24 字节的 `{"error":"fetch failed"}`
 * —— 手机端只看到"上传失败",客服拿到的日志也只有一句 undici 的 `fetch failed`,
 * 既分不清"上游没起来"和"请求太大超时",也没法告诉用户该做什么。分类后:
 *   - `upstream_timeout`     本机 dsh web 120s 没响应(大文件/上游卡住);
 *   - `upstream_unreachable` 连不上本机 dsh web(退出/换端口/连接被重置);
 *   - `upstream_error`       其余(带原始 message 与 cause code)。
 * 纯函数、无 IO —— 502 回包与日志共用同一份结论,导出给用例钉住 code。
 *
 * @param {any} e fetch 抛出的错误(可能带 undici 的 `cause.code`)
 * @returns {{code:string,message:string,detail:string}}
 */
export function classifyUpstreamError(e) {
  const name = String((e && e.name) || "");
  const msg = String((e && e.message) || e || "");
  const cause = e && typeof e.cause === "object" && e.cause ? e.cause : null;
  const causeCode = String((cause && cause.code) || (e && e.code) || "").toUpperCase();
  if (name === "TimeoutError" || name === "AbortError" || /timed out|timeout|aborted due to timeout/i.test(msg)) {
    return {
      code: "upstream_timeout",
      message: `本机 dsh web 在 ${Math.round(HTTP_TIMEOUT_MS / 1000)} 秒内没有响应(文件太大或电脑端卡住),请稍后重试;反复失败请确认电脑端 DSH 仍在运行。`,
      detail: causeCode || name || "timeout"
    };
  }
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR|socket hang up|fetch failed|other side closed|terminated/i.test(causeCode + " " + msg)) {
    return {
      code: "upstream_unreachable",
      message: "连不上电脑端的 dsh web(可能已退出或换了端口);bridge 会自动重新发现,请稍后重试。",
      detail: causeCode || msg.slice(0, 80)
    };
  }
  return {
    code: "upstream_error",
    message: `转发到本机 dsh web 失败: ${msg || "未知错误"}`,
    detail: causeCode
  };
}

/** 在 `/api/file?path=...` 的 path 参数里取文件名(取最后一段;非法输入回落 download)。 */
export function downloadFilenameOf(filePath) {
  const raw = String(filePath || "").replace(/[\x00-\x1f\x7f]/g, "");
  const cleaned = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = cleaned.split("/").filter(Boolean).pop() || "";
  return base && base !== "." && base !== ".." ? base : "download";
}

/**
 * 下载语义(C):给 `/api/file` 的**导航**请求补 `Content-Disposition: attachment`。
 *
 * 【为什么需要】上游 dsh web 的 `/api/file` 只给 `Content-Type`,**没有** Content-Disposition
 * (dsh-api-session-controller 的 serveFile)。iOS Safari 于是把 PDF/大图**内联**打开;
 * 而上游同时带 `Content-Security-Policy: sandbox; default-src 'none'`,内联页经常直接空白 ——
 * 用户看到的正是"下载只能在电脑端查看"。加 attachment 让手机浏览器落到下载管理器。
 *
 * 【为什么只对导航加】同一个 `/api/file` 也被官方前端当 `<img src>` 用(聊天里的绝对路径图片),
 * 无差别加 attachment 有把图片预览打成下载的风险。判定顺序:
 *   1. 方法必须是 GET,路径必须是 `/api/file`;
 *   2. 响应必须是 2xx 且**有实体**(200/206):4xx/5xx 是错误页,加了 attachment 会
 *      让浏览器把「登录失效/文件太大」的报错正文**下载成文件**,比原来更糟;
 *   3. 上游**已经**给了 content-disposition(attachment 或 inline)→ 一律不覆盖(上游语义优先);
 *   4. `?download=1/0` 显式指定:1 强制加、0 强制不加;
 *   5. 没有显式参数时看导航特征:有 `sec-fetch-dest` 就只认 `document`;
 *      没有(老浏览器)则要求 Accept 含 `text/html`(导航)。
 *      `image`/`empty`(fetch/XHR)/`iframe` 一律不动 —— 子资源加载本来就不受 attachment 影响,
 *      但没必要冒任何风险。
 *
 * @param {{method?:string,path?:string,status?:number,reqHeaders?:object,resHeaders?:object}} args
 * @returns {string|null} 需要附加的 Content-Disposition 值;null = 不附加
 */
export function downloadDispositionOf({ method = "GET", path = "", status = 200, reqHeaders = {}, resHeaders = {} } = {}) {
  if (String(method || "").toUpperCase() !== "GET") return null;
  if (status !== 200 && status !== 206) return null; // 错误页不伪装成下载
  const raw = String(path || "");
  const q = raw.indexOf("?");
  const pathname = q === -1 ? raw : raw.slice(0, q);
  const search = q === -1 ? "" : raw.slice(q + 1);
  if (pathname !== "/api/file") return null;
  if (headerValue(resHeaders, "content-disposition")) return null; // 上游已有 → 不覆盖
  let params = null;
  try {
    params = new URLSearchParams(search);
  } catch {
    params = null;
  }
  const explicit = params ? params.get("download") : null;
  if (explicit === "0" || explicit === "false") return null;
  if (explicit !== "1" && explicit !== "true") {
    const dest = headerValue(reqHeaders, "sec-fetch-dest").toLowerCase();
    if (dest) {
      if (dest !== "document") return null;
    } else if (!headerValue(reqHeaders, "accept").toLowerCase().includes("text/html")) {
      return null; // 没有导航特征(老浏览器) → 保守不动
    }
  }
  const name = downloadFilenameOf(params ? params.get("path") : "");
  // RFC 5987 的 ext-value:Safari/Chrome/Firefox 都认 filename*;同时给一个 ASCII 回退,
  // 免得只认 filename= 的老客户端把文件存成 URL 里的 "file"(连带丢扩展名)。
  // 非 ASCII 名(中文等)的 ASCII 回退统一成 download.<ext> —— 比一串下划线可读。
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(name) || [""])[0];
  const ascii = /[^\x20-\x7e]/.test(name) ? `download${ext}` : name.replace(/["\\]/g, "_") || "download";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * 进行中的 SSE 流:frameId → AbortController。
 * 手机侧断开时,中继会发 `http-abort`,这里据此掐掉上游(否则电脑上会留一条永不结束的连接)。
 */
const streamAborts = new Map();

/**
 * 进行中的**普通** HTTP 请求:frameId → AbortController（B2，2026-11-08）。
 *
 * 为什么需要:以前只有 SSE 能被取消。普通大响应（`/plugins/` 聚合包、大文件预览）在手机
 * 放弃（nginx 499 / 切页 / 锁屏）之后，桥仍然会把整包读完、gzip 完、**继续往隧道里灌**，
 * 占住数据队列队头把同设备后续请求堵在后面 —— 2026-11-07 事故里 77 次 499 每次都这么放大。
 * 现在 `http-abort` 同时掐上游 fetch（AbortController）并调用发送器的 `drop(id)` 丢掉未发分片。
 * 回滚:`DSH_BRIDGE_ABORT_DEAD=0`（旧中继从不发这个帧，所以默认开对老链路也是零行为）。
 */
const httpAborts = new Map();

/** `http-abort` 是否也取消普通 HTTP 请求（纯函数，便于用例钉住；默认开，`0`=关）。 */
export function abortDeadEnabled(env = process.env) {
  const raw = env?.DSH_BRIDGE_ABORT_DEAD;
  if (raw === undefined || raw === null || raw === "") return true;
  const v = String(raw).trim().toLowerCase();
  return !["0", "false", "off", "no", "disabled"].includes(v);
}
const ABORT_DEAD_ENABLED = abortDeadEnabled();

/** 测试钩子：当前在飞的普通 HTTP 请求数（不改变任何行为）。 */
export function __httpInflightForTest() {
  return httpAborts.size;
}

/**
 * 中继在 `tunnel-register-ok` 里声明支持的**追加帧能力**。
 *
 * 为什么必须协商:browser→中继→bridge 是两段**独立升级**的链路。
 * 新 bridge 的流式帧(`http-chunk`/`http-end`)对**旧中继**是不认识的 —— 旧中继会把
 * "仅头部"帧当成一个完整的空响应直接 `end()`,SSE 于是变成"秒断 + 浏览器狂重连",
 * 比原来的 120 秒挂起**更糟**。所以能力由中继声明:拿不到 `http-stream` 就老实退回
 * 旧的整包缓冲行为(慢,但正确)。默认空集合 = 保守(连不上/旧中继都不冒险用新帧)。
 */
const routerCaps = new Set();

/**
 * SSE(`text/event-stream`)流式转发。
 *
 * 为什么必须流式:`doHttp` 是「整包 `await res.arrayBuffer()`」的语义,而 SSE **永不结束** ——
 * 实测 DSH 的 `/plugins/events`(client-hmr 的事件通道)每次页面加载都把这条请求挂满
 * bridge 的 120s 上游超时,然后报错;浏览器 EventSource 立刻重连,于是手机端 Network 里
 * **永远有一条转圈的请求**,页面也始终拿不到事件。
 *
 * 帧协议(对中继**追加**、与既有 `http` 帧并存;不认识 streaming 的旧中继只会忽略后续
 * chunk,退化成"空 body 后结束",不会把页面打挂):
 *   ← { id, type:"http",       status, headers, streaming:true }  仅头部,无 body
 *   ← { id, type:"http-chunk", seq, body, bodyBase64:true }       0..n 次
 *   ← { id, type:"http-end",   seq }                              流结束(含出错收尾)
 *   → { id, type:"http-abort" }                                   手机断开 → 掐上游
 *
 * ⚠️ E2EE 路径**不**走这里:信封是"一问一答"的结构,SSE 要逐块封/解需要另立协议;
 *    而现实里 SSE 由 `EventSource` 发出、shim 不接管它(不带头部信封标记),
 *    所以密文流根本不存在 —— 真要做时再单独设计,不要在这里偷偷降级成明文。
 *
 * @returns {Promise<{status:number, chunks:number, bytes:number, aborted?:boolean}>}
 */
async function doHttpStream(send, id, method, path, reqHeaders) {
  const safe = safePath(path);
  if (safe === null) throw new Error("非法路径");
  const reqHdrs = sanitizeRequestHeaders(reqHeaders);
  const ck = harnessCookieOf(); // 新版 dsh web 的浏览器会话 Cookie(否则 401 白页)
  if (ck) reqHdrs.Cookie = ck;
  const controller = new AbortController();
  streamAborts.set(id, controller);

  let res;
  try {
    res = await fetch(`${UPSTREAM}${safe}`, { method, headers: reqHdrs, signal: controller.signal });
  } catch (e) {
    streamAborts.delete(id);
    throw e; // 头部都还没发出去 → 交给调用方回一个普通错误帧
  }

  const status = res.status;
  // 头部帧:告诉中继"这是一条流",随后才逐块推 body
  // 这些帧都带上 `id` 元信息（不进协议字节）—— B2 取消时 `drop(id)` 才能把还没发出去的分片
  // 整条丢掉（手机断开 SSE 后，别让已入队的块继续占隧道队头）。
  send({
    id,
    type: "http",
    status,
    headers: sanitizeResponseHeaders(Object.fromEntries(res.headers.entries())),
    streaming: true
  }, { id });

  let seq = 0;
  let bytes = 0;
  try {
    const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        bytes += value.length;
        send({ id, type: "http-chunk", seq: ++seq, body: Buffer.from(value).toString("base64"), bodyBase64: true }, { id });
      }
    }
  } catch (e) {
    // 头部已经发出去了:这里**绝不能**抛(调用方会用普通帧回 502,而中继那边响应头已定,
    // 再写一次 head 会炸)。统一以 http-end 收尾,让 EventSource 按自己的节奏重连。
    const aborted = controller.signal.aborted === true;
    streamAborts.delete(id);
    send({ id, type: "http-end", seq, ...(aborted ? { aborted: true } : { error: String(e?.message || e) }) }, { id });
    return { status, chunks: seq, bytes, aborted };
  }
  streamAborts.delete(id);
  send({ id, type: "http-end", seq }, { id });
  return { status, chunks: seq, bytes };
}

/** 从环境变量读「慢响应日志」参数（B0；纯函数，便于用例钉住）。 */
export function slowRespLogOptions(env = process.env) {
  const num = (name, dflt) => {
    const raw = env?.[name];
    if (raw === undefined || raw === null || raw === "") return dflt;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  };
  return {
    thresholdMs: num("DSH_BRIDGE_SLOW_RESP_MS", 2000), // 总耗时 ≥ 该值才记一条
    windowMs: num("DSH_BRIDGE_SLOW_LOG_MS", 3000)      // 全局节流窗口（0 = 每次都记，排障用）
  };
}

/**
 * 慢响应日志行（B0，2026-11-08）。
 *
 * 为什么必须单独一行：线上"卡 20 分钟"的真问题是**首屏资源从 PC 出来只有 3–16KB/s**，
 * 而原日志只有 "→ 200 (3200ms, 1700KB)" 这种粒度 —— 分不清慢在
 * ①宿主拼包/首包、②读上游响应体、③gzip、④注入、⑤**排队等隧道**。
 * 这条行把五段摊开，是判断"流式化/取消/字节削减"谁该先做的直接依据。
 * 纯函数（便于单测行格式；不碰任何业务语义）。
 */
export function formatSlowResponse({
  method = "GET", path = "/", status = 0, totalMs = 0,
  timings = {}, queueWaitMs = -1, queue = null, outBytes = 0
} = {}) {
  const ms = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 ? `${Math.round(Number(n))}ms` : "-");
  const kb = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 ? `${(Number(n) / 1024).toFixed(0)}KB` : "-");
  const q = queue && Number.isFinite(Number(queue.queued))
    ? `${Number(queue.queued)}条/${Number(queue.queuedBytes) || 0}B`
    : "-";
  return `[bridge] 慢响应: ${String(method || "GET")} ${String(path || "/").split("?")[0]} → ${Number(status) || 0} `
    + `总 ${ms(totalMs)} | 上游首包 ${ms(timings.ttfbMs)} 读体 ${ms(timings.readMs)} 注入 ${ms(timings.injectMs)} gzip ${ms(timings.gzipMs)} `
    + `| 入队→发完 ${ms(queueWaitMs)} | 队列 ${q} | 下行 ${kb(outBytes)}`;
}

/** 取隧道发送器挂在 send 上的进程内 stats()（DataChannel 路径没有 → null）。 */
function senderStatsOf(dchOrSend) {
  try {
    return typeof dchOrSend?.stats === "function" ? dchOrSend.stats() : null;
  } catch {
    return null;
  }
}

async function doHttp(method, path, reqHeaders, body, isB64, opts = {}) {
  const safe = safePath(path);
  if (safe === null) throw new Error("非法路径");
  const url = `${UPSTREAM}${safe}`;
  const reqHdrs = sanitizeRequestHeaders(reqHeaders);
  const ck = harnessCookieOf(); // 新版 dsh web 的浏览器会话 Cookie(否则 401 白页)
  if (ck) reqHdrs.Cookie = ck;
  const init = { method, headers: reqHdrs };
  if (body !== undefined && body !== null && body !== "") {
    // 新协议 http 帧的 body 一律 base64;旧协议 body 是原始文本
    init.body = isB64 ? Buffer.from(String(body), "base64") : String(body);
  }
  // B0 计时：首包 / 读体 / 注入 / gzip 四段分开记（慢响应日志要能一眼看出是谁慢）。
  // ⚠️ timings 用**不可枚举**属性挂回结果对象：`JSON.stringify(reply)` 不会把它带进协议帧
  //    （隧道帧字节必须与改动前逐字节一致）。
  // B2：可被中继的 `http-abort` 取消（手机已放弃这条响应）。
  //   仍然保留 120s 上游超时语义：两个信号任一触发都中止 fetch。
  const abortSignal = opts?.signal
    ? (typeof AbortSignal.any === "function"
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)])
      : opts.signal) // 极老 Node 没有 AbortSignal.any：退化成"只受取消控制"（超时由中继兜底）
    : AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const timings = { ttfbMs: -1, readMs: -1, injectMs: -1, gzipMs: -1 };
  let tMark = Date.now();
  let res = await fetch(url, { ...init, signal: abortSignal });
  timings.ttfbMs = Date.now() - tMark;
  tMark = Date.now();
  // 大响应流式（0.8.3）：先窥探前 N 字节；超过阈值就整条改走 http-chunk，不再等整包再发。
  // 见 streamResponseOut 顶部注释（31MB 会话列表 = 51–93 秒首字节的直接成因）。
  let peekedBuf = null;
  if (opts?.stream && canStreamBig({ method, path: safe, contentType: res.headers.get("content-type"), status: res.status, stream: opts.stream, caps: routerCaps })) {
    const peek = await peekBody(res, STREAM_BIG_BYTES);
    if (!peek.done) {
      const hdrs = sanitizeResponseHeaders(Object.fromEntries(res.headers.entries()));
      const ct = res.headers.get("content-type") || "";
      const disposition = downloadDispositionOf({ method, path: safe, status: res.status, reqHeaders, resHeaders: hdrs });
      if (disposition) hdrs["content-disposition"] = disposition;
      timings.readMs = Date.now() - tMark;
      console.log(`[bridge] 大响应改流式: ${method} ${path} → ${res.status} (${(peek.chunks.reduce((n, c) => n + c.length, 0) / 1024).toFixed(0)}KB 已就绪, 阈值 ${(STREAM_BIG_BYTES / 1048576).toFixed(1)}MB)`);
      return await streamResponseOut({ send: opts.stream.send, id: opts.stream.id, status: res.status, headers: hdrs, contentType: ct, peek });
    }
    peekedBuf = Buffer.concat(peek.chunks);
  }
  let buf = peekedBuf ?? Buffer.from(await res.arrayBuffer());
  timings.readMs = Date.now() - tMark;
  // 手机端 401「dsh web authentication required」自愈:
  //   dsh web 每次重启都会换签名密钥 → 插件代持的旧 Cookie 立即失效。撞到该 401 时
  //   ① 写「作废」标记(插件在面板轮询时秒级重换 Cookie);
  //   ② 若此刻 Cookie 已被插件换成新的(文件变了),**立刻用新 Cookie 重试一次** ——
  //      这样用户连一次错误页都看不到,不需要任何手动操作。
  if (res.status === 401) {
    const text = buf.length > 0 && buf.length < 4096 ? buf.toString("utf8") : "";
    if (text.includes(HARNESS_UNAUTHORIZED_TEXT)) {
      markHarnessCookieRevoked();
      const fresh = harnessCookieOf();
      if (fresh && fresh !== ck) {
        console.log("[bridge] 浏览器会话 Cookie 已失效,用新 Cookie 重试一次:", path);
        const retryHdrs = sanitizeRequestHeaders(reqHeaders);
        retryHdrs.Cookie = fresh;
        tMark = Date.now();
        res = await fetch(url, { ...init, headers: retryHdrs, signal: abortSignal });
        timings.ttfbMs = Date.now() - tMark;
        tMark = Date.now();
        buf = Buffer.from(await res.arrayBuffer());
        timings.readMs = Date.now() - tMark;
      } else {
        console.warn("[bridge] 浏览器会话 Cookie 已失效(已标记,等待插件重换):", path);
      }
    }
  }
  // 移动端适配层:text/html(含 </head> 且匹配官方特征)在 gzip 前注入响应式 <style>/<script>;
  // 非 html / SSE / 二进制 / 上游已压缩等其余响应一律原样(env DSH_MOBILE_ADAPTER=0 关闭)。
  // sanitizeResponseHeaders 会剥 content-encoding(undici 已解压,原头会误导浏览器);
  // 若我们自行 gzip,必须在 sanitize 之后把 content-encoding: gzip 补回,手机才能正确解压。
  const headers = sanitizeResponseHeaders(Object.fromEntries(res.headers.entries()));
  const contentType = res.headers.get("content-type") || "";
  // 下载语义(C):`/api/file` 的**导航**响应补 Content-Disposition: attachment。
  // 上游只给 Content-Type(iOS 会内联打开 PDF/大图,叠加 sandbox CSP 后常常一片空白),
  // 手机浏览器就不会落到下载管理器 —— 判据见 downloadDispositionOf(子资源/图片不动)。
  {
    const disposition = downloadDispositionOf({ method, path: safe, status: res.status, reqHeaders, resHeaders: headers });
    if (disposition) headers["content-disposition"] = disposition;
  }
  if (!contentType.includes("text/event-stream")) { // SSE 长连不缓冲不注入(见模块注释)
    tMark = Date.now();
    const m = maybeInjectMobileAdapter({ buf, contentType });
    if (m.injected) {
      console.log(`[bridge] mobile-adapter 注入 ${path}: ${(buf.length / 1024).toFixed(0)}KB → ${(m.buf.length / 1024).toFixed(0)}KB`);
      buf = m.buf;
      armMirrorLoadWatch(path);
    }
    // 镜像页加载故障采集器（2026-10-17，**与 e2ee 无关**）：出问题的用户往往没开 E2EE，
    // 所以无条件注入。只在失败时上报（见 mirror-diag-script.js），零 DOM 改动。
    {
      const d = maybeInjectMirrorDiag({ buf, contentType });
      if (d.injected) {
        console.log(`[bridge] mirror-diag 注入 ${path}: ${(buf.length / 1024).toFixed(0)}KB → ${(d.buf.length / 1024).toFixed(0)}KB`);
        buf = d.buf;
      }
    }
    // E2EE 镜像页加密 shim(Phase-4):仅桥端 e2ee 启用时注入(e2ee.enabled=false → 零注入零行为)
    if (e2ee.enabled) {
      const s = maybeInjectE2eeShim({ buf, contentType });
      if (s.injected) {
        console.log(`[bridge] e2ee-shim 注入 ${path}: ${(buf.length / 1024).toFixed(0)}KB → ${(s.buf.length / 1024).toFixed(0)}KB`);
        buf = s.buf;
      }
    }
    timings.injectMs = Date.now() - tMark;
  }
  // DSH can return an RPC error (including permission denied) with HTTP 200.
  // Inspect the local plaintext before gzip; no payload goes into telemetry.
  if (opts?.checkRpc) opts.checkRpc(buf);
  tMark = Date.now();
  const compressed = await maybeCompressResponse({
    buf,
    contentType,
    // 🔴 必须传空:这里的 `buf` 是 **undici 已经解压过**的明文,不是上游线速字节。
    //    以前传的是 `res.headers.get("content-encoding")` —— 而 undici 解压之后**仍会把该头留着**
    //    (本文件 sanitizeResponseHeaders 的注释正是这么写的:"undici 已自动解压 body,
    //     content-encoding/length 会误导浏览器")。于是 maybeCompressResponse 看到 "gzip"
    //    就保守地 `return null`,**永不重压** —— 实测代价:线上 dsh web 的 `/plugins/??`
    //    聚合包本来 gzip 后 5.12MB,被原样发出 13.39MB(2.6×),免费档 1Mbps 下从 40 秒变成 100+ 秒。
    //    传空之后语义才是自洽的:"我手上这份 buf 是未编码的明文,可以压"。
    contentEncoding: "",
    acceptEncoding: headerValue(reqHeaders, "accept-encoding"),
    status: res.status,
    method
  });
  if (compressed) {
    console.log(`[bridge] gzip ${path}: ${(buf.length / 1024).toFixed(0)}KB → ${(compressed.buf.length / 1024).toFixed(0)}KB (${(100 * (1 - compressed.buf.length / buf.length)).toFixed(0)}% 减小)`);
    buf = compressed.buf;
    Object.assign(headers, compressed.headers);
  }
  timings.gzipMs = Date.now() - tMark;
  const reply = {
    status: res.status,
    headers,
    body: buf.toString("base64"),
    bodyBase64: true
  };
  // ⚠️ 不可枚举：`JSON.stringify(reply)`（= 真正发出去的隧道帧）不会带上 timings，
  //    协议字节与改动前逐字节一致；只有本进程的慢响应日志/用例看得到它。
  Object.defineProperty(reply, "timings", { value: timings, enumerable: false });
  return reply;
}

/**
 * 构造 e2ee http 响应帧（**导出给用例**：第三层 base64 的去留必须有测试钉住）。
 *
 * 【0.6.15】这里曾经是 `body: Buffer.from(JSON.stringify(respEnv)).toString("base64")`
 * + `bodyBase64: true` —— 也就是把整个信封 JSON 再 base64 一次。中继拿到它做的第一件事
 * 就是解回 UTF-8 再写给手机，所以这一层**纯属白花 33% 流量**，而且正好落在按流量计量的
 * bridge→中继 那条 WS 上（用户实测那条聚合包：12.69 MiB vs 直接发 UTF-8 的 9.5 MiB）。
 * 中继对两种形态都支持（`frame.bodyBase64` 真假之分），所以直接发 UTF-8 明文即可。
 *
 * @param {string|number} id 帧 id
 * @param {string} sessId E2EE 会话 id（只进标记头）
 * @param {object} respEnv 已封好的响应信封
 * @returns {{id:any,type:string,status:number,headers:object,body:string,bodyBase64:boolean}}
 */
export function e2eeHttpResponseFrame(id, sessId, respEnv) {
  return {
    id,
    type: "http",
    status: 200, // 外层一律 200,真实状态在信封明文 st 里(§4.3)
    headers: {
      "content-type": ENVELOPE_CONTENT_TYPE,
      "x-dsh-e2ee": `v=2;s=${sessId};k=http-resp`
    },
    body: JSON.stringify(respEnv),
    bodyBase64: false // ★ 第三层 base64 在这里被去掉（见上）
  };
}

/**
 * 「镜像页交付了、但页面再也没回来」的看门狗（2026-09-25）。
 *
 * 【为什么需要】首屏提示层被整块删除后，页面上不再有任何东西能告诉用户"没加载完"
 * （那正是用户的要求：不许再有会盖住界面的层）。但**服务端能看见一个更硬的信号**：
 * 我们把镜像页 HTML 交付给手机后，官方前端一定会在几秒内发一串请求（模块、会话、mux…）。
 * 若 60 秒内一个都没有，那这个页面几乎必然没起来 —— 这时在**日志**里留一条带时间戳的结论，
 * 用户「复制诊断信息」或 `dsh-remote doctor` 时就能看到，不用再靠猜。
 *
 * 代价与边界：
 *   · 只是**一次**待办标记 + 一个 unref 定时器，没有额外请求、没有额外文件；
 *   · 60 秒很宽松（正常加载 1~3 秒就回来一串请求）；用户"打开就关掉"最多多一行日志；
 *   · 只记日志，不做任何用户可见动作（不注入、不弹层、不改状态）。
 */
let mirrorLoadWatch = null;
function armMirrorLoadWatch(path) {
  mirrorLoadWatch = { at: Date.now(), path };
  const timer = setTimeout(() => {
    if (!mirrorLoadWatch) return;
    const waited = Math.round((Date.now() - mirrorLoadWatch.at) / 1000);
    console.error(`[bridge] ⚠️ 镜像页疑似没加载起来：交付 ${mirrorLoadWatch.path} 后 ${waited} 秒内没有任何后续请求`
      + `（正常 1~3 秒就会有一串）。手机侧请刷新一次；仍不行把这条日志发给客服。`);
    mirrorLoadWatch = null;
  }, 60 * 1000);
  timer.unref?.();
}

// The attachment ID is content-addressed and must also be authorized by
// this session's message history from the local signed-in DSH instance.
async function attachmentResponse(bodyB64, signal) {
  const rpc = async (method, args) => {
    if (!["session/page", "session/events"].includes(method)) throw new Error("unsupported method");
    const rpcId = randomUUID();
    const cookie = harnessCookieOf();
    const res = await fetch(UPSTREAM + "/api/" + method, {
      method:"POST", redirect:"error",
      signal: typeof AbortSignal.any === "function" ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : signal,
      headers:{ "content-type":"application/json", ...(cookie ? { cookie } : {}) },
      body:JSON.stringify({ type:"client-request", rpcId, method, payload:{ args } }),
    });
    if (!res.ok) throw Object.assign(new Error("history unavailable"), { status:res.status });
    const data = await res.json();
    if (data?.rpcId !== rpcId || data?.result?.ok !== true) {
      throw Object.assign(new Error("history unavailable"), { code:data?.result?.error?.code });
    }
    return data.result.value;
  };
  let request;
  try {
    if (typeof bodyB64 === "string" && bodyB64.length < 4096) {
      request = JSON.parse(Buffer.from(bodyB64, "base64").toString("utf8"));
    }
  } catch { /* malformed request, rejected by readFileAttachment */ }
  const { status, body } = await readFileAttachment(request, { rpc });
  return { status, headers:{ "content-type":"application/octet-stream" }, body:body.toString("base64") };
}

export async function handleHttpFrame(dchOrSend, frame) {
  const send = toSender(dchOrSend);
  const { id, method = "GET", path = "/", headers = {}, body, bodyBase64: isB64 } = frame;
  const t0 = Date.now();
  // 长请求(大文件上传)的可观测性:上行字节与耗时都要进日志/错误回包,见 B 段注释。
  const bytesIn = requestBodyBytes(body, !!isB64);
  const isLongRequest = LONG_REQUEST_PATH_RE.test(String(path));
  // 页面还活着：任何后续请求都撤掉「镜像页加载」看门狗（见 armMirrorLoadWatch）
  if (mirrorLoadWatch) { mirrorLoadWatch = null; }
  // 桌面授权引导(方案A):POST /_e2ee/intro(device/channel 形态归一)—— 本地应答,不连上游
  if (method === "POST" && path === "/_e2ee/intro") {
    return answerIntro(send, id);
  }
  if (method === "POST" && path === "/_e2ee/pair-v1") {
    let result = null;
    try {
      if (typeof body === "string" && body.length < 256) {
        const request = JSON.parse(isB64 ? Buffer.from(body, "base64").toString("utf8") : body);
        result = appPair?.redeem(request.id, e2ee);
      }
    } catch { /* 统一失败，不在日志中记录凭据或请求体 */ }
    return send({
      id, type: "http", status: result ? 200 : 404,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: Buffer.from(JSON.stringify(result || { ok: false })).toString("base64"), bodyBase64: true
    });
  }
  // B2（2026-11-08）：每个上游请求一个可取消信号。中继在手机放弃（499/切页/锁屏）时会发
  // `http-abort`；以前只有 SSE 能被取消，普通大响应会在手机走人后继续读完/gzip/灌隧道。
  const httpAc = new AbortController();
  httpAborts.set(id, httpAc);
  // E2EE 信封标记即信号(§4.3):有标记=加密,无标记=明文 v1。
  // 解封失败绝不静默降级 → 明文错误 + x-dsh-e2ee-error 头 + 日志。
  if (hasEnvelopeMarker(headers)) {
    if (!e2ee.enabled) {
      console.error(`[bridge] e2ee http ${method} ${path}: bridge 未启用 E2EE,拒绝解封(不静默降级)`);
      httpAborts.delete(id);
      return sendE2eeHttpError(send, id, new E2eeError("e2ee_disabled", "bridge 端未启用端到端加密(请检查账号密码/服务端开关)"));
    }
    try {
      const bodyText = Buffer.from(String(body || ""), "base64").toString("utf8");
      let env;
      try {
        env = JSON.parse(bodyText);
      } catch {
        throw new E2eeError("bad_envelope", "帧体不是合法 E2EE 信封 JSON");
      }
      // 防重放 + 会话校验(unknown_session / not_verified / replay 在此抛出)
      const session = e2ee.guardHttpRequest(String(env?.s || ""), env);
      const opened = session.open({ kind: "http", dir: "p2b", env, counter: env?.c ?? 0 });
      const req = decodeHttpRequestPlain(opened.data);
      if (send.sealed && (!allowedInner(path, req) ||
          headers["x-dsh-e2ee"] !== `v=2;s=${env.s};k=http`)) {
        throw new E2eeError("bad_envelope", "密封请求与路由不一致");
      }
      // 客户端是否声明"响应用二进制明文框架"（省掉正文那一层 base64，见 e2ee-client.mjs 长注释）。
      // 老客户端（native.html 的 WC-CORE / 企业版内置那份）不声明 → 照旧走 JSON，零影响。
      // ★ 这个头**无条件**摘掉再转发：它是端到端内部协商头，不是业务头，不该出现在上游请求里
      //   （哪怕客户端给了个我们看不懂的值，也不能原样漏给 dsh web）。
      const wantBinPlain = wantsBinaryResponsePlain(req.headers);
      const upstreamHeaders = stripPlainWantHeader(req.headers);
      let reply, rpcOk = true;
      if (req.method === "POST" && req.path === "/api/dsh-remote/file-attachment") {
        reply = await attachmentResponse(req.bodyB64, httpAc.signal);
      } else if (req.method === "POST" && req.path === "/api/dsh-remote/approval-context") {
        let context = null;
        try {
          const { eventId } = JSON.parse(Buffer.from(req.bodyB64, "base64").toString("utf8"));
          context = pushReporter?.context(eventId);
        } catch { /* 统一按无上下文处理 */ }
        reply = { status: context ? 200 : 404, headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify(context || {})).toString("base64") };
      } else {
        const checkRpc = send.lan && req.method === "POST" ? buf => {
          try { rpcOk = JSON.parse(buf)?.result?.ok === true; } catch { rpcOk = false; }
        } : null;
        reply = await doHttp(req.method, req.path, upstreamHeaders, req.bodyB64, true, { signal: httpAc.signal, checkRpc });
      }
      const bodyBuffer = Buffer.from(reply.body, "base64");
      const plain = encodeHttpResponsePlain({ status: reply.status, headers: reply.headers, bodyBuffer, binary: wantBinPlain });
      // 响应压缩已发生在 doHttp(明文侧,gzip 在加密前 §4.7);信封用 http-resp kind
      const respEnv = session.seal({ kind: "http-resp", dir: "b2p", counter: env?.c ?? 0, data: plain, reqNonceB64: String(env?.n || "") });
      // ★ 0.6.15：**不再**把整个信封 JSON 再 base64 一次（第三层）。理由见 e2eeHttpResponseFrame。
      const lanSuccess = send.lan && rpcOk && reply.status >= 200 && reply.status < 300;
      send(e2eeHttpResponseFrame(id, env.s, respEnv), lanSuccess ? { lanSuccess } : undefined);
      console.log(`[bridge] e2ee http ${req.method} ${req.path.split("?")[0]} → ${reply.status} (${Date.now() - t0}ms, 信封 ${(reply.body.length * 3 / 4 / 1024).toFixed(0)}KB)`);
      return;
    } catch (e) {
      if (httpAc.signal.aborted) {
        // 手机已放弃：不是上游故障，不要打"解封失败"，也不要回错误帧（中继侧 pending 已删）。
        console.log(`[bridge] e2ee http ${method} ${path} 已取消(手机断开)`);
        return;
      }
      console.error(`[bridge] e2ee http ${method} ${path} 解封失败: ${e.message || e}(不回退明文)`);
      return sendE2eeHttpError(send, id, e);
    } finally {
      httpAborts.delete(id);
    }
  }
  try {
    // SSE 必须流式转发(否则会挂满 120s 超时,见 doHttpStream 注释)。
    // 客户端是 EventSource 时必带 Accept: text/event-stream,以此为准(不看路径白名单,免得漏)。
    if (routerCaps.has("http-stream") && String(headerValue(headers, "accept") || "").includes("text/event-stream")) {
      const s = await doHttpStream(send, id, method, path, headers);
      console.log(`[bridge] ${method} ${path} → SSE ${s.status} (${Date.now() - t0}ms, ${s.chunks} 块 / ${(s.bytes / 1024).toFixed(1)}KB${s.aborted ? ", 手机已断开" : ""})`);
      return;
    }
    const reply = await doHttp(method, path, headers, body, !!isB64, { signal: httpAc.signal, stream: { send, id } });
    if (reply && reply.streamed === true) {
      // 已在 doHttp 内部逐块推完（头帧/chunk/end 都发过了），这里只记一条日志。
      console.log(`[bridge] ${method} ${path} → 流式 ${reply.status} (${reply.ms}ms, ${reply.chunks} 块 / ${(reply.bytes / 1024).toFixed(1)}KB${reply.aborted ? ", 上游中断" : ""})`);
      return;
    }
    reply.id = id;
    reply.type = "http";
    const ms = Date.now() - t0;
    const outBytes = Math.floor((reply.body.length * 3) / 4);
    // B0：入队前先取一次队头厚度（"排队等隧道"是 3–16KB/s 现象里最需要被看见的一段）。
    const queueAtEnqueue = senderStatsOf(dchOrSend);
    const tEnqueue = Date.now();
    let queueWaitMs = -1;
    const sent = send(reply, {
      id, // B2：让发送器能按 id 取消这条响应的未发分片
      onFlushed: () => {
        // 只有真正发完才记"入队→发完"；中途被取消/断线不会走到这里（不会假装成功）。
        queueWaitMs = Date.now() - tEnqueue;
        const totalMs = Date.now() - t0;
        if (totalMs < SLOW_RESP.thresholdMs) return;
        if (!slowRespLogAllow()) return;
        console.log(formatSlowResponse({
          method, path, status: reply.status, totalMs,
          timings: reply.timings || {},
          queueWaitMs,
          queue: queueAtEnqueue,
          outBytes
        }));
      }
    });
    if (isLongRequest) {
      // 长请求(大文件上传)单独记:上行字节、总耗时、状态码 —— 客服排查"上传失败"最需要这三样。
      console.log(`[bridge] ${method} ${path} → ${reply.status} (${ms}ms, 上行 ${(bytesIn / 1024 / 1024).toFixed(2)}MB, 下行 ${(outBytes / 1024).toFixed(0)}KB)`);
    } else {
      console.log(`[bridge] ${method} ${path} → ${reply.status} (${ms}ms, ${(outBytes / 1024).toFixed(0)}KB)`);
    }
    reportUndelivered(sent, { method, path, phase: "reply", ms, bytesIn, outBytes });
  } catch (e) {
    // B2：被中继取消（手机已放弃）不是上游故障 —— 不要触发"重新发现上游"，也不要回 502 帧
    // （中继侧 pending 已删，回了也没人收）。只留一行证据。
    if (httpAc.signal.aborted) {
      console.log(`[bridge] ${method} ${path} 已取消(手机断开): ${Date.now() - t0}ms, 上行 ${bytesIn}B`);
      return;
    }
    // 上游不可达是「端口可能变了」的最强信号（Desktop 换端口 / dsh web 重启到别的端口）：
    // 触发一次带冷却的重新发现，后续请求自动跟上，不必重启 bridge。
    void refreshUpstream("上游请求失败");
    const ms = Date.now() - t0;
    const info = classifyUpstreamError(e);
    const detail = info.detail ? `, detail=${info.detail}` : "";
    const tag = isLongRequest ? "长请求" : "普通请求";
    const line = `[bridge] ${method} ${path} 上游错误(${info.code}): ${info.message}（${tag}, ${ms}ms, 上行 ${bytesIn}B${detail}）`;
    if (isLongRequest || info.code !== "upstream_error") console.error(line);
    else console.log(line);
    // 502 body:从 `{"error":"fetch failed"}`(24 字节、用户与客服都看不懂)改成
    // `{error:{code,message,...}}` —— 与 bridge/router 其它错误回包同一形态。
    // 兼容:保留顶层 code/message,老读取方从 error 字符串改读这两个即可。
    const payload = {
      error: {
        code: info.code,
        message: info.message,
        method,
        path,
        bytes: bytesIn,
        durationMs: ms,
        ...(info.detail ? { detail: info.detail } : {})
      },
      code: info.code,
      message: info.message
    };
    const sent = send({
      id,
      type: "http",
      status: 502,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      body: Buffer.from(JSON.stringify(payload)).toString("base64"),
      bodyBase64: true
    });
    reportUndelivered(sent, { method, path, phase: "502", ms, bytesIn, outBytes: 0 });
  } finally {
    httpAborts.delete(id); // B2：无论成功/失败/取消，都别把 controller 留在表里
  }
}

/**
 * 回包没送进隧道(ws 已断/缓冲写失败)时的**唯一在线证据**。
 *
 * 中继侧对"bridge 断开"只会回一句 `502 device_offline`,bridge 这边如果静默吞掉,
 * 事后就分不清是"桥没收到请求"还是"桥回了但没送出去"。这里只在 send 明确返回 false
 * (makeChunkedSender 捕获到 ws.send 抛错)时记一行 —— 不改变任何行为。
 */
function reportUndelivered(sent, { method, path, phase, ms, bytesIn, outBytes }) {
  if (sent !== false) return;
  console.error(`[bridge] ${method} ${path} ${phase} 回包未能送入中继(tunnel_closed): ${ms}ms, 上行 ${bytesIn}B, 下行 ${outBytes}B`);
}

/** 桌面授权引导(方案A):POST /_e2ee/intro —— 桥端本地应答,不连上游。
 *  路由层已按 dsh_token cookie 完成同账号授权(device/channel 形态都只到本设备);
 *  这里仅当桥端 E2EE 启用时一次性下发派生 MK(内存转发,不落盘不写日志)。 */
function answerIntro(send, id) {
  let ok = false;
  let body;
  try {
    const g = e2ee.introGrant();
    body = { ok: true, v: 2, grant: "desktop-intro", mk: g.mk, profile: g.profile, epoch: g.epoch, ts: Date.now() };
    ok = true;
    console.log("[bridge] e2ee intro → 手机(同一账号,已授权;MK 仅内存一次性下发)");
  } catch (e) {
    const code = e instanceof E2eeError ? e.code : "e2ee_disabled";
    body = { ok: false, v: 2, error: { code, message: e?.message || "电脑端未启用端到端加密,无法授权引导" } };
    console.log(`[bridge] e2ee intro 被拒(${code}): ${e?.message || ""}`);
  }
  send({
    id,
    type: "http",
    status: ok ? 200 : 409,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    body: Buffer.from(JSON.stringify(body)).toString("base64"),
    bodyBase64: true
  });
}

/** E2EE 失败回包:明文(无信封标记)+ x-dsh-e2ee-error,绝不把无法解密的密文当正文转发。 */
function sendE2eeHttpError(send, id, err) {
  const code = err instanceof E2eeError ? err.code : "e2ee_failed";
  const message = `⚠ 无法解密/未加密(${code}): ${err?.message || code}`;
  send({
    id,
    type: "http",
    status: 502,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-dsh-e2ee-error": code
    },
    body: Buffer.from(JSON.stringify({ error: { code, message } })).toString("base64"),
    bodyBase64: true
  });
}

/** 旧协议(无 type):body 为原始文本,回包 body 为原始文本。 */
export async function handleLegacyFrame(dchOrSend, frame) {
  const send = toSender(dchOrSend);
  const { id, method = "GET", path = "/", body } = frame;
  const t0 = Date.now();
  try {
    const reply = await doHttp(method, path, { "content-type": "application/json" }, body, false);
    // 旧协议:body 转回文本(兼容 index.html 控制台)
    const text = Buffer.from(reply.body, "base64").toString("utf8");
    send({ id, status: reply.status, headers: reply.headers, body: text });
    console.log(`[bridge] legacy ${method} ${path} → ${reply.status} (${Date.now() - t0}ms)`);
  } catch (e) {
    void refreshUpstream("上游请求失败(legacy)");
    console.log(`[bridge] legacy ${method} ${path} 上游错误: ${e.message}`);
    send({ id, status: 502, headers: {}, body: JSON.stringify({ error: String(e.message || e) }) });
  }
}

// ---- WebSocket 透传 ----

// ws 会话表:frame id → ws 客户端。DataChannel 断开时统一关闭。
//  - 普通/数据流:{ ws, opened, e2ee? };
//  - e2ee 数据流额外带 e2ee:{ s(E2eeSession), wsLabel, p2bLast, b2pLast };
//  - 控制通道(/_e2ee/ctrl)不连上游,单列 ctrlConns。
const wsSessions = new Map();
// Reopening a captured mux must not reset its receive counter or signal
// another activation. Use the same bounded replay window as encrypted HTTP.
const lanLabels = new HttpNonceGuard();

/** E2EE 错误码 → 手机可读文案(明文 e2ee-error;绝不静默)。 */
function e2eeCodeOf(err) {
  return err instanceof E2eeError ? err.code : "e2ee_failed";
}

function sendCtrlMsg(send, id, obj) {
  send({ id, type: "ws-msg", data: JSON.stringify(obj), binary: false });
}

function sendCtrlError(send, id, code, extra = "") {
  console.error(`[bridge] e2ee ctrl 错误: ${code}${extra ? " — " + extra : ""}`);
  sendCtrlMsg(send, id, { v: 2, type: "e2ee-error", code, ...(extra ? { message: extra } : {}) });
}

/** 控制通道 ws-open:不连上游,应答 ok 后按 §5.2 跑握手(hello/ack → 探测)。 */
function openControlWs(send, id) {
  if (!e2ee.enabled) {
    console.log(`[bridge] e2ee ctrl 被拒(桥端未启用): id=${id}`);
    send({ id, type: "ws-open", ok: false, code: 1008, reason: "e2ee_disabled:bridge 未启用端到端加密" });
    return;
  }
  wsSessions.delete(id);
  ctrlConns.set(id, { sessId: null });
  send({ id, type: "ws-open", ok: true });
  console.log(`[bridge] e2ee ctrl 通道已开 (id=${id}),等待 hello`);
}

/** 控制通道消息:明文 hello / AEAD 探测信封(§5.2)。 */
function handleCtrlMessage(send, id, rawText) {
  const conn = ctrlConns.get(id);
  if (!conn) return;
  let obj;
  try {
    obj = JSON.parse(rawText);
  } catch {
    sendCtrlError(send, id, "bad_msg", "非 JSON 控制消息");
    return;
  }
  if (!obj || typeof obj !== "object") return;
  if (obj.type === "e2ee-hello") {
    try {
      const { session, ack } = e2ee.handleHello(obj);
      conn.sessId = session.sessId;
      sendCtrlMsg(send, id, ack);
    } catch (e) {
      sendCtrlError(send, id, e2eeCodeOf(e), e?.message || "");
    }
    return;
  }
  if (obj.v === 2 && obj.k === "ctrl") {
    // AEAD 探测(密文信封);失败 → bad_key 提示手机“密码/密钥不一致”,绝不静默
    if (!conn.sessId) {
      sendCtrlError(send, id, "unknown_session", "探测先于 hello");
      return;
    }
    try {
      const { reply } = e2ee.handleProbe(conn.sessId, obj);
      sendCtrlMsg(send, id, reply);
    } catch (e) {
      const code = e2eeCodeOf(e);
      // 探测解密失败对手机语义统一为 bad_key(§5.2;密码不一致/改密未更新)
      sendCtrlError(send, id, code === "auth_failed" || code === "bad_key" ? "bad_key" : code, e?.message || "");
    }
    return;
  }
  // 其余控制消息忽略
}

/* ── ws-open 快速应答（2026-10-23，生产「手机连不上」主因链 #1 的另一半）────────────
 *
 * 旧契约：收到 ws-open → 连上游 WebSocket → **等上游 open** 才回 ok。
 *   上游连不上时（桌面端换端口/宿主重启），手机要等到 router 的 20s 超时才看到失败；
 *   而 bridge 发送队列被大响应占住时（另见 makePrioritySender），连"回 ok"都排不上。
 *
 * 新契约：校验通过 → **立刻回 ok** → 再连上游。
 *   · 手机拿到 ok 后立刻发的消息（mux 订阅/首帧）进 pending 队列，上游 open 后按序补发，
 *     上限 WS_OPEN_PENDING_MAX_FRAMES / BYTES（只是上游建立期间的过渡，正常是几十 ms）。
 *   · 上游最终失败/超时 → 回 ``ws-close``(1011, retryable) —— 此时升级早已完成，
 *     再回 ws-open 失败帧没有意义（router 已把手机 WS 交给上层）。
 *   · 失败路径照旧触发 refreshUpstream（端口漂移自愈，见 test/bridge-upstream-refresh）。
 *   · E2EE 语义不变：带 &e2ee= 的流仍然**先**校验会话（未验证/不存在 → 1008 + 可自动重握手
 *     信号），校验通过才 ack，绝不在未验证的会话上转发任何数据（§4.6/§5.2）。
 */
export const WS_OPEN_UPSTREAM_TIMEOUT_MS = 10_000;
export const WS_OPEN_PENDING_MAX_FRAMES = 512;
export const WS_OPEN_PENDING_MAX_BYTES = 2 * 1024 * 1024;

/** ws-open 拒绝帧；extra 里放机器可读信号（手机据此自动重握手，而不是让用户去解锁）。 */
function sendWsOpenReject(send, id, code, reason, extra = {}) {
  send({ id, type: "ws-open", ok: false, code, reason, at: Date.now(), ...extra });
}

/** 已 ack 之后的上游失败：只能换成 ws-close 收尾（升级已完成，不能再回 ws-open 失败帧）。 */
function failAckedWs(send, id, phase, reason, extra = {}) {
  send({ id, type: "ws-close", code: 1011, reason: `${phase}: ${reason}`, phase, at: Date.now(), ...extra });
}

/** 上游 open 前把消息排队；open 后按序补发。overflow 返回 false（调用方关流）。 */
function enqueuePendingWsMsg(session, payload, binary) {
  const bytes = Buffer.isBuffer(payload) ? payload.length : String(payload).length;
  if (session.pending.length >= WS_OPEN_PENDING_MAX_FRAMES || session.pendingBytes + bytes > WS_OPEN_PENDING_MAX_BYTES) {
    return false;
  }
  session.pending.push({ data: payload, binary });
  session.pendingBytes += bytes;
  return true;
}

/** 把一条消息发到上游；上游还没 open 就排队（见上方 ws-open 快速应答说明）。 */
function forwardToUpstream(send, id, session, payload, binary) {
  const ws = session.ws;
  if (session.opened && ws && ws.readyState === WebSocket.OPEN) {
    try {
      if (binary) ws.send(payload);
      else ws.send(String(payload));
    } catch (e) {
      console.log(`[bridge] ws-send err: ${e.message}`);
    }
    return true;
  }
  if (session.cancelled || session.failed) return false;
  if (enqueuePendingWsMsg(session, payload, binary)) return true;
  console.error(`[bridge] ws-open 待发队列溢出(id=${id}),关闭该流(上游建立过慢)`);
  session.cancelled = true;
  try { session.ws?.terminate?.(); } catch { /* 忽略 */ }
  wsSessions.delete(id);
  try { failAckedWs(send, id, "upstream_ws_open_slow", "上游连接建立过慢，待发消息超限"); } catch { /* 忽略 */ }
  return false;
}

export async function handleWsOpen(dchOrSend, frame) {
  const send = toSender(dchOrSend);
  const { id, path = "/", headers = {} } = frame;
  // 控制通道(device 形态 /remote/<dev>/_e2ee/ctrl 与 channel 形态都归一到 /_e2ee/ctrl)
  if (path.startsWith("/_e2ee/")) {
    return openControlWs(send, id);
  }
  // e2ee 标记数据流:&e2ee=<sessId>&w=<8B hex>(§4.6);未启用/会话未验证 → 显式拒绝
  const tagged = parseWsE2eeParams(path);
  if (tagged) {
    if (!e2ee.enabled) {
      noteE2eeWsReject("disabled"); // 可观测计数（见 noteE2eeWsReject；不改行为）
      sendWsOpenReject(send, id, 1008, "e2ee_disabled:bridge 未启用端到端加密(请用明文连接)");
      return;
    }
    const esess = e2ee.sessionOf(tagged.sessId);
    if (!esess || !esess.verified) {
      // 会话可能刚被重启/被 LRU 挤掉：把「可自动重握手」写成机器可读信号，
      // 手机侧据此自动重建会话，而不是弹「请重新解锁」让用户输密码（生产 3964 次/设备）。
      noteE2eeWsReject("locked");
      console.error(`[bridge] e2ee ws 拒绝(会话未解锁/未验证): ${path}`);
      sendWsOpenReject(send, id, 1008, "e2ee_session_locked:加密会话已失效，需要重新握手", {
        retryable: true,
        action: "rehandshake"
      });
      return;
    }
    // 探测前不转发任何数据(§4.6/§5.2:探测通过后数据流才可建);此时已验证 → 安全
  }
  const previous = wsSessions.get(id);
  if (previous) {
    previous.cancelled = true;
    try { previous.ws?.terminate?.(); } catch { /* 忽略 */ }
    wsSessions.delete(id);
  }
  const safe = safePath(tagged ? tagged.upstreamPath : path);
  if (safe === null) { sendWsOpenReject(send, id, 400, "非法路径"); return; }

  const session = { ws: null, opened: false, pending: [], pendingBytes: 0, cancelled: false, failed: false };
  if (tagged && e2ee.enabled) {
    // 会话必须已 verified(上面已校验),给该流独立的收发密钥与方向计数
    session.e2ee = { s: e2ee.sessionOf(tagged.sessId), wsLabel: tagged.wsLabel, p2bLast: -1, b2pLast: -1 };
  }
  wsSessions.set(id, session);
  // ★ 快速应答：先回 ok，再连上游（理由见上方长注释）
  const acked = send({ id, type: "ws-open", ok: true, fast: true });
  if (acked === false) { wsSessions.delete(id); return; }

  const url = `${UPSTREAM.replace(/^http/, "ws")}${safe}`;
  let ws;
  try {
    ws = new WebSocket(url, { headers: buildWsHeaders(headers), followRedirects: false });
  } catch (e) {
    wsSessions.delete(id);
    session.failed = true;
    void refreshUpstream("ws-open 上游连接失败");
    failAckedWs(send, id, "upstream_ws_open_failed", String(e?.message || e), { retryable: true });
    return;
  }
  session.ws = ws;
  /** 上游没建立就失败：统一收尾（只发一次）。 */
  const failUpstream = (phase, reason) => {
    if (session.opened || session.failed || session.cancelled) return;
    session.failed = true;
    try { clearTimeout(openTimer); } catch { /* 忽略 */ }
    session.pending.length = 0;
    session.pendingBytes = 0;
    wsSessions.delete(id);
    // ★ 上游可能已经换端口（桌面端 App 重启会换本地端口，生产日志里抓到过
    //   `upstream_ws_open_failed ... ECONNREFUSED 127.0.0.1:19387`）。
    //   HTTP 失败路径早就会触发重新发现，**WS 失败路径之前漏了** —— 而镜像页常常
    //   先开 WS（控制通道/数据通道），于是端口变了以后一直失败、页面白屏，直到用户
    //   手动重开。这里补上：本次失败照旧通知手机，但立即触发重新发现，下一次重试命中新端口。
    void refreshUpstream("ws-open 上游连接失败");
    // 已 ack → 用 ws-close 收尾（1011 + retryable），手机侧走正常重连，不必干等 20s 超时。
    failAckedWs(send, id, phase, reason, { retryable: true });
  };
  let openTimer = null;
  openTimer = setTimeout(() => {
    failUpstream("upstream_ws_open_timeout", `上游 WebSocket ${Math.round(WS_OPEN_UPSTREAM_TIMEOUT_MS / 1000)}s 未建立`);
  }, WS_OPEN_UPSTREAM_TIMEOUT_MS);
  openTimer.unref?.();
  ws.on("open", () => {
    if (session.cancelled || session.failed) { try { ws.terminate(); } catch { /* 忽略 */ } return; }
    try { clearTimeout(openTimer); } catch { /* 忽略 */ }
    session.opened = true;
    console.log(`[bridge] ws-open ${session.e2ee ? "(e2ee) " : ""}${safe} (id=${id}, 快速应答)`);
    // 上游建立期间手机已经发来的消息按序补发
    const pending = session.pending;
    session.pending = [];
    session.pendingBytes = 0;
    for (const item of pending) {
      try {
        if (item.binary) ws.send(item.data);
        else ws.send(String(item.data));
      } catch { /* 上游立刻又出错 → close 路径收尾 */ }
    }
    if (pending.length > 0) console.log(`[bridge] ws-open 补发 ${pending.length} 条上游建立期间的消息(id=${id})`);
  });
  ws.on("message", (data, isBinary) => {
    // 上游 → 手机:加密流逐条封信封(b2p 独立计数);明文流原样透传
    if (session.e2ee) {
      try {
        const e2 = session.e2ee;
        e2.b2pLast += 1;
        const plain = isBinary ? Buffer.from(data) : Buffer.from(String(data), "utf8");
        const env = e2.s.seal({
          kind: "w",
          dir: "b2p",
          counter: e2.b2pLast,
          data: plain,
          t: isBinary ? 1 : 0,
          wsLabel: e2.wsLabel
        });
        let lanSuccess = false;
        if (send.lan && e2.streamId && !isBinary) {
          let event;
          try { event = JSON.parse(plain); } catch { /* unknown mux frame */ }
          if (event?.streamId === e2.streamId) {
            if (event.type === "item") lanSuccess = true;
            if (event.type === "end" || event.type === "error") {
              e2.streamId = null;
              send.unconfirm?.();
            }
          }
        }
        send({ id, type: "ws-msg", data: JSON.stringify(env), binary: false }, lanSuccess ? { lanSuccess } : undefined);
      } catch (e) {
        console.error(`[bridge] e2ee ws 上游→手机 封包失败(id=${id}): ${e.message}`);
      }
      return;
    }
    const payload = isBinary ? Buffer.from(data).toString("base64") : data.toString();
    send({ id, type: "ws-msg", data: payload, binary: isBinary });
  });
  ws.on("close", (code, reason) => {
    if (session.cancelled) return; // 手机侧已关 / 被新连接取代 / 队列溢出，已收尾
    if (!session.opened) {
      // 快速应答之后才断：走统一失败收尾（ws-close 1011 + 触发上游重发现）
      failUpstream("upstream_ws_open_failed", `上游 WebSocket 未建立就关闭(code=${code}${reason ? ", " + reason : ""})`);
      return;
    }
    console.log(`[bridge] ws-close ${path} (id=${id}, code=${code})`);
    wsSessions.delete(id);
    send({ id, type: "ws-close", code: code ?? 1006, reason: reason?.toString() ?? "" });
  });
  ws.on("error", (e) => {
    console.log(`[bridge] ws-error ${path} (id=${id}): ${e.message || ""}`);
    if (!session.opened) {
      // ★ 未建立就失败：触发上游重新发现（端口漂移自愈，见 failUpstream 内注释）。
      failUpstream("upstream_ws_open_failed", String(e.message || "ws error"));
    }
  });
}

export function handleWsMessage(_dchOrSend, frame) {
  const { id, data, binary } = frame;
  const conn = ctrlConns.get(id);
  if (conn) {
    // 控制通道消息不走上游
    if (binary) {
      sendCtrlError(toSender(_dchOrSend), id, "bad_msg", "控制通道只接受文本消息");
      return;
    }
    handleCtrlMessage(toSender(_dchOrSend), id, String(data));
    return;
  }
  const session = wsSessions.get(id);
  if (!session) return;
  const send = toSender(_dchOrSend);
  if (session.e2ee) {
    // 加密流:逐条解封 → 原文转发上游;AEAD 失败 → 1008 关闭并回告(不静默降级)
    try {
      const env = JSON.parse(binary ? Buffer.from(data, "base64").toString("utf8") : String(data));
      const e2 = session.e2ee;
      if (!env || env.v !== 2 || env.k !== "w") throw new E2eeError("bad_envelope", "e2ee ws 消息不是 w 信封");
      if (!Number.isInteger(env.c) || env.c <= e2.p2bLast) throw new E2eeError("replay", `e2ee ws 计数重放/乱序 ${env.c}`);
      const opened = e2.s.open({ kind: "w", dir: "p2b", env, counter: env.c, wsLabel: e2.wsLabel });
      if (send.lan) {
        if (e2.p2bLast === -1 && !lanLabels.check(e2.s.sessId, e2.wsLabel)) {
          throw new E2eeError("replay", "LAN stream reused");
        }
        let cmd;
        try { cmd = JSON.parse(opened.data); } catch { /* opaque payload */ }
        if (cmd?.type === "open" && typeof cmd.streamId === "string") e2.streamId = cmd.streamId;
        if (cmd?.type === "cancel" && cmd.streamId === e2.streamId) {
          e2.streamId = null;
          send.unconfirm?.();
        }
      }
      e2.p2bLast = env.c;
      // 上游可能还在建立(ws-open 快速应答)：forwardToUpstream 会排队、open 后补发
      forwardToUpstream(send, id, session, opened.t === 1 ? opened.data : opened.data.toString("utf8"), opened.t === 1);
    } catch (e) {
      console.error(`[bridge] e2ee ws 解封失败(id=${id}): ${e.message || e}(不回退明文,1008 关闭)`);
      const ws = session.ws;
      if (send.lan) session.cancelled = true; // authentication failure, not an upstream outage
      try { ws?.close?.(1008, "⚠ e2ee 消息无法解密"); } catch { /* 忽略 */ }
      wsSessions.delete(id);
      try { send({ id, type: "ws-close", code: 1008, reason: "⚠ e2ee 消息无法解密" }); } catch { /* 忽略 */ }
    }
    return;
  }
  forwardToUpstream(send, id, session, binary ? Buffer.from(data, "base64") : String(data), Boolean(binary));
}

export function handleWsClose(_dchOrSend, frame) {
  const { id, code, reason } = frame;
  const conn = ctrlConns.get(id);
  if (conn) {
    ctrlConns.delete(id);
    return;
  }
  const session = wsSessions.get(id);
  if (!session) return;
  session.cancelled = true; // 手机侧主动关：不要再补发 pending / 不要再回 ws-close
  wsSessions.delete(id);
  try { session.ws?.close?.(code && typeof code === "number" ? code : 1000, reason || ""); } catch { /* 忽略 */ }
}

/** DataChannel 断开:关闭所有 ws 会话与控制通道。 */
export function closeAllWsSessions() {
  for (const session of wsSessions.values()) {
    session.cancelled = true;
    try { session.ws?.terminate?.(); } catch { /* 忽略 */ }
  }
  wsSessions.clear();
  ctrlConns.clear();
}

// ============================================================
// 认证(SaaS: device-login; 开源自部署: 本地访问密钥 /_login)
// ============================================================

/** 本地认证(自部署):用访问密钥向 router POST /_login 换本地 JWT。 */
async function resolveLocalToken() {
  const key = process.env.DSH_BRIDGE_LOCAL_KEY || "";
  if (!key || !TUNNEL_URL) return "";
  try {
    // 从隧道地址推导同源 HTTP 入口:wss://host:port → https://host:port
    const u = new URL(TUNNEL_URL);
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    u.pathname = "/_login";
    const r = await fetch(u.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key })
    });
    const d = await r.json();
    if (r.status === 200 && d.token) {
      console.log("[bridge] 本地认证成功(开源自部署),已获取 JWT");
      return d.token;
    }
    console.error(`[bridge] 本地认证失败(${r.status}): ${d.error?.message || "未知错误"}(请检查 DSH_BRIDGE_LOCAL_KEY)`);
    process.exit(1);
  } catch (e) {
    console.error(`[bridge] 无法连接本地认证 ${u?.toString?.() || TUNNEL_URL}: ${e.message}`);
    process.exit(1);
  }
}

async function resolveToken(refresh = false) {
  if (TOKEN && !refresh) { console.log("[bridge] 使用 DSH_BRIDGE_TOKEN"); return TOKEN; }
  // 开源自部署:访问密钥优先(不依赖闭源 enterprise 账号体系)
  if (process.env.DSH_BRIDGE_LOCAL_KEY && !refresh) return resolveLocalToken();
  if (PHONE && PASSWORD) {
    console.log(`[bridge] 用账号 ${PHONE} 登录换取 JWT...`);
    try {
      // 设备登录:登录接口已加图形验证码(bridge 无法人工输验证码),走免验证码的 device-login
      const r = await fetch(API_BASE + "/api/device-login", {
        method: "POST",
        headers: { "content-type": "application/json", ...(process.env.DSH_BRIDGE_SECRET ? { "x-dsh-bridge-secret": process.env.DSH_BRIDGE_SECRET } : {}) },
        body: JSON.stringify({ phone: PHONE, email: PHONE, password: PASSWORD, device_id: DEVICE_ID })
      });
      const d = await r.json();
      if (r.status === 200 && d.token) {
        console.log("[bridge] 登录成功,已获取 JWT");
        // 登录成功 = 限流窗口已结束（服务端成功即清零），把退避提示删掉让 watcher 恢复正常节奏
        try { fs.rmSync(path.join(path.dirname(CONFIG_PATH), ".dsh-login-ratelimited"), { force: true }); } catch { /* 非关键 */ }
        return d.token;
      }
      if (r.status === 429) {
        // 服务端登录限流（每 IP 5 次失败 / 15 分钟）。**这不是密码错**：
        // 旧文案一律提示"请检查 DSH_BRIDGE_EMAIL / DSH_BRIDGE_PASSWORD"，把限流误报成凭据问题，
        // 用户会去反复改密码、反而把窗口拖长（2026-09-19 实测）。
        const waitMs = Number(d.retry_after_ms) > 0 ? Number(d.retry_after_ms) : 0;
        console.error(`[bridge] 登录被服务端限流（429）${waitMs ? `，约 ${Math.ceil(waitMs / 1000)} 秒后自动重试` : "，请稍后自动重试"}`);
        console.error("[bridge] 凭据没错，是这台机器的出口 IP 短时间登录失败过多被临时限制；无需改密码。");
        // 把"最早可重试时刻"落盘：watcher 据此退避，避免 10 秒一次空撞限流
        try {
          const until = Date.now() + (waitMs || 5 * 60 * 1000);
          fs.writeFileSync(path.join(path.dirname(CONFIG_PATH), ".dsh-login-ratelimited"), String(until));
        } catch { /* 非关键 */ }
        process.exit(3);
      }
      console.error(`[bridge] 登录失败(${r.status}): ${d.error?.message || "未知错误"}`);
      console.error("[bridge] 请检查 DSH_BRIDGE_EMAIL / DSH_BRIDGE_PASSWORD,或直接设 DSH_BRIDGE_TOKEN");
      process.exit(1);
    } catch (e) {
      console.error(`[bridge] 无法连接账号 API ${API_BASE}: ${e.message}`);
      process.exit(1);
    }
  }
  if (TOKEN) {
    console.error("[bridge] DSH_BRIDGE_TOKEN 已失效且无账号密码可刷新,请更换 token 后重启");
    process.exit(1);
  }
  console.error("[bridge] 无认证配置:请设 DSH_BRIDGE_TOKEN / 手机号+密码,或开源自部署的 DSH_BRIDGE_LOCAL_KEY");
  process.exit(1);
}

// ============================================================
// 隧道模式:bridge 主动连 relay-router(多设备主用)
// ============================================================

let tunnelRetry = 0;
/** C2：连续收到 close code=4000 的次数（跨 connectTunnel 保留；非 4000 的断开清零）。 */
let consecutive4000 = 0;

/* ── 重连策略（C2 + C5）────────────────────────────────────────────────────────
 *
 * code=4000 的语义（中继 relay-router/src/index.mjs 唯一用途）：**同 deviceId 的新连接
 * 把本条连接顶掉了**（replaced by new connection）。所以对被踢的一方，"重连"的唯一效果
 * 是把对方再顶一次 —— 两个实例就这么以 2~3.5s 的周期乒乓（生产日志 dev-a50dced9cc19
 * 327 次/10min、win32 持续互踢 6 台里 3 台全 0.7.2）。
 *
 * 修法（诊断报告 04 §4.4.2 的 P0-1）：
 *   · 第 1 次 4000 → 长退避 30~60s（是原来 2s 的 15~30 倍），让"新连接"先站稳；
 *   · 连续第 2 次 4000 → 直接优雅退出（退出码 4），把设备让给对方。watcher 收到 code=4
 *     会暂停 5 分钟再拉，避免继续对新实例发起第 3 次顶撞。
 *   · 非 4000 的普通断线保持原有指数退避，但上限 30s→10s 并加 0~3s 抖动（C5）：
 *     30s 上限会让"一次瞬时断网"恢复得比必要慢得多；抖动则避免多台设备同秒重连造成
 *     中继/nginx 连接尖峰（诊断 R1 的连接耗尽与重连风暴互相放大）。
 *     抖动只加在 base ≥4s 的档位：第一档（2s）保持确定值，测试里"5 秒内必须重连"的
 *     硬期限才不会被随机数撞破。
 */
export const DUPLICATE_CLOSE_CODE = 4000;
/** bridge 判定"本机已有另一个同 deviceId 实例"后的退出码（必须与 dsh-setup.mjs 的常量一致）。 */
export const DUPLICATE_INSTANCE_EXIT_CODE = 4;
/**
 * 设备登记遇到**防滥用硬上限**（`device_bind_cap`）后的专用退出码（必须与 dsh-setup.mjs 的常量一致）。
 *
 * 为什么要跟普通失败（exit 1）分开：普通失败是瞬时的（网络/服务端抖动），watcher 10s 重拉是对的；
 * 而"已绑定条数 ≥ 硬上限"是**永久性**失败——用户不去手机端解绑就不会好。旧实现两者都走 exit(1)，
 * watcher 于是每 10s 拉起一次、每 10s 撞一次 409，日志刷屏还把真正的第一现场淹没（契约 §6.4 P0）。
 * 用专用退出码让 watcher 做指数退避（10s→1min→5min→15min，封顶 30min），用户解绑后自动恢复。
 */
export const DEVICE_BIND_CAP_EXIT_CODE = 5;
export const DUPLICATE_RECONNECT_BASE_MS = 30_000;
export const MAX_RECONNECT_DELAY_MS = 10_000;
export const RECONNECT_JITTER_MS = 3_000;
export const RECONNECT_JITTER_MIN_BASE_MS = 4_000;

/**
 * 算下一次重连：返回 { exit, delayMs, consecutive4000, reason }。
 * @param {{ code?: number, retry?: number, consecutive4000?: number, rand?: () => number }} args
 */
export function reconnectPlan({ code, retry = 0, consecutive4000: prev = 0, rand = Math.random } = {}) {
  if (code === DUPLICATE_CLOSE_CODE) {
    const next = Math.max(0, prev) + 1;
    if (next >= 2) return { exit: true, delayMs: 0, consecutive4000: next, reason: "duplicate-exit" };
    const delayMs = DUPLICATE_RECONNECT_BASE_MS + Math.floor(rand() * DUPLICATE_RECONNECT_BASE_MS);
    return { exit: false, delayMs, consecutive4000: next, reason: "duplicate-backoff" };
  }
  const n = Math.max(0, retry);
  const base = Math.min(MAX_RECONNECT_DELAY_MS, 2_000 * 2 ** n);
  const jitter = base >= RECONNECT_JITTER_MIN_BASE_MS ? Math.floor(rand() * RECONNECT_JITTER_MS) : 0;
  return { exit: false, delayMs: base + jitter, consecutive4000: 0, reason: "normal" };
}

/**
 * 心跳一拍（C5）：连续丢 HEARTBEAT_MAX_MISSED_PONGS 次 pong 才判定隧道已死。
 * 纯函数，便于单测（"丢 1 次就断"是这次要改掉的旧契约）。
 */
export function heartbeatStep({ pongReceived, missedPongs = 0 }) {
  if (pongReceived) return { missedPongs: 0, terminate: false, ping: true };
  const missed = Math.max(0, missedPongs) + 1;
  const terminate = missed >= HEARTBEAT_MAX_MISSED_PONGS;
  return { missedPongs: missed, terminate, ping: !terminate };
}

/* ── 心跳自适应（2026-10-23，生产「DSH 主线程卡顿 → 自杀式重连」）──────────────
 *
 * 【问题】固定 20s 心跳 + 固定"丢 2 个 pong 就断"：DSH 主线程被大任务/大响应占住时
 *   （pong 由 ws 库在 socket 事件里回，但事件循环被占就排不上队），连续两拍收不到 pong
 *   就 terminate → 重建隧道 → 手机侧所有在途请求断掉、页面重连，而卡顿本来几十 ms~几秒
 *   就过去了。生产 13706 次/天 bridge 断开里有一大批是这么来的。
 *
 * 【做法】判定窗口按「链路 RTT + 本地事件循环延迟」动态放宽，ping 间隔按 RTT 略微拉长：
 *   · rtt ≥ 1s          → 判定窗口 +1 拍（慢链路多给一拍），ping 间隔同时拉长到 1.5x（≤60s）
 *   · 事件循环延迟 ≥500ms → 判定窗口 +1 拍（本机忙，pong 不是"没回来"而是"没轮到处理"）
 *   健康链路（rtt 低、不忙）下窗口仍是 2 拍 —— 与旧契约完全一致，不快也不慢。
 *   上限 4 拍可配（DSH_BRIDGE_HEARTBEAT_MAX_MISSED），DSH_BRIDGE_HEARTBEAT_ADAPT=0 可退回旧契约。
 *   最坏发现"真死"的耗时 = 4 拍 ≈ 80s，仍远小于移动网络 NAT 空闲超时（2~5 分钟）。
 *
 * 纯函数，便于单测（test/bridge-heartbeat-adaptive.test.mjs）。
 */
export const HEARTBEAT_RTT_SLOW_MS = 1000;      // RTT 超过它视为慢链路
export const HEARTBEAT_LAG_BUSY_MS = 500;       // 事件循环延迟超过它视为本机繁忙
export const HEARTBEAT_MAX_MISSED_CAP_DEFAULT = 4;
export const HEARTBEAT_MAX_INTERVAL_MS = 60_000;
/** 自适应开关/上限（环境变量；测试与运维可覆盖）。 */
export const HEARTBEAT_ADAPTIVE = process.env.DSH_BRIDGE_HEARTBEAT_ADAPT !== "0";
export const HEARTBEAT_MAX_MISSED_CAP = (() => {
  const n = Number(process.env.DSH_BRIDGE_HEARTBEAT_MAX_MISSED);
  return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.floor(n)) : HEARTBEAT_MAX_MISSED_CAP_DEFAULT;
})();

/**
 * 心跳一拍（自适应版）。
 * @param {object} o
 * @param {boolean} [o.pongReceived] 上一拍发出后是否收到 pong
 * @param {number} [o.missedPongs] 此前连续丢了几拍
 * @param {number|null} [o.rttMs] 最近 RTT（null=还没测到）
 * @param {number} [o.eventLoopLagMs] 本机事件循环延迟
 * @param {number} [o.baseIntervalMs] ping 间隔基准
 * @param {number} [o.baseMaxMissed] 判定窗口基准（旧契约 2）
 * @param {number} [o.maxMissedCap] 判定窗口上限
 * @param {boolean} [o.adaptive] false = 完全退回旧契约（interval 不变、窗口=baseMaxMissed）
 * @returns {{intervalMs:number, maxMissed:number, missedPongs:number, terminate:boolean, ping:boolean, degraded:boolean, reasons:string[]}}
 */
export function adaptiveHeartbeat({
  pongReceived = false,
  missedPongs = 0,
  rttMs = null,
  eventLoopLagMs = 0,
  baseIntervalMs = TUNNEL_HEARTBEAT_DEFAULT_MS,
  baseMaxMissed = HEARTBEAT_MAX_MISSED_PONGS,
  maxMissedCap = HEARTBEAT_MAX_MISSED_CAP_DEFAULT,
  adaptive = true
} = {}) {
  const base = Math.max(100, Number(baseIntervalMs) || TUNNEL_HEARTBEAT_DEFAULT_MS);
  const baseMax = Math.max(1, Number(baseMaxMissed) || HEARTBEAT_MAX_MISSED_PONGS);
  const cap = Math.max(baseMax, Math.min(8, Number(maxMissedCap) || HEARTBEAT_MAX_MISSED_CAP_DEFAULT));
  const missed = pongReceived ? 0 : Math.max(0, missedPongs) + 1;
  if (!adaptive) {
    return {
      intervalMs: base,
      maxMissed: baseMax,
      missedPongs: missed,
      terminate: !pongReceived && missed >= baseMax,
      ping: !(!pongReceived && missed >= baseMax),
      degraded: false,
      reasons: []
    };
  }
  const reasons = [];
  let maxMissed = baseMax;
  let intervalMs = base;
  const lag = Math.max(0, Number(eventLoopLagMs) || 0);
  const rtt = rttMs === null || rttMs === undefined ? null : Math.max(0, Number(rttMs) || 0);
  if (lag >= HEARTBEAT_LAG_BUSY_MS) {
    maxMissed += 1;
    reasons.push("event_loop_busy");
  }
  if (rtt !== null && rtt >= HEARTBEAT_RTT_SLOW_MS) {
    maxMissed += 1;
    intervalMs = Math.min(HEARTBEAT_MAX_INTERVAL_MS, Math.round(base * 1.5));
    reasons.push("rtt_slow");
  }
  maxMissed = Math.min(cap, Math.max(1, maxMissed));
  const terminate = !pongReceived && missed >= maxMissed;
  return { intervalMs, maxMissed, missedPongs: missed, terminate, ping: !terminate, degraded: reasons.length > 0, reasons };
}

/**
 * 事件循环延迟探针（本进程）。1s 一拍，记"实际触发时刻比预期晚多少"。
 * 只是给心跳判定的输入，不做任何业务动作；unref 不阻塞退出。
 */
let eventLoopLagMs = 0;
let eventLoopLagTimer = null;
export function startEventLoopLagMonitor({ intervalMs = 1000 } = {}) {
  if (eventLoopLagTimer) return () => {};
  const tick = Math.max(100, Number(intervalMs) || 1000);
  let expected = Date.now() + tick;
  eventLoopLagTimer = setInterval(() => {
    const now = Date.now();
    eventLoopLagMs = Math.max(0, now - expected);
    expected = now + tick;
  }, tick);
  eventLoopLagTimer.unref?.();
  return () => {
    if (eventLoopLagTimer) { try { clearInterval(eventLoopLagTimer); } catch { /* 忽略 */ } }
    eventLoopLagTimer = null;
    eventLoopLagMs = 0;
  };
}
/** 当前事件循环延迟（毫秒；未启用探针时为 0）。 */
export function currentEventLoopLagMs() { return eventLoopLagMs; }
/** 测试钩子：直接设定延迟读数。 */
export function __setEventLoopLagForTest(ms) { eventLoopLagMs = Math.max(0, Number(ms) || 0); }
/** 把 DSH_BRIDGE_TUNNEL_URL 归一化为 router 注册端点(缺省补 / _bridge)。 */
function tunnelEndpoint(raw) {
  try {
    const u = new URL(raw);
    const p = u.pathname.replace(/\/+$/, "");
    u.pathname = p === "" || p === "/" ? "/_bridge" : p;
    return u.toString();
  } catch {
    return raw + "/_bridge";
  }
}

/** 账号设备表登记:手机端 /api/devices 才能看到本设备(带稳定 device_id)。自建模式无账号体系,跳过。
 *
 * @returns {Promise<{status:"ok"|"locked", locked?:object}>}
 *   `locked` = 服务端按套餐额度判定本机不可用（旧版 409 `device_limit_exceeded` 或新契约 `device_locked`）。
 *   此时**不要**再去连隧道，由调用方进入解锁轮询（见 enterLockedWait）。
 */
async function registerDeviceInAccount(token) {
  if (process.env.DSH_BRIDGE_LOCAL_KEY) return { status: "ok", local: true }; // 自建模式:设备列表来自 router 实时 WS 注册表
  const pubKey = resolveDevicePubKey();
  // 渠道归因码（可选）：安装器 `--ref 368` 写进配置，这里随设备登记原样带给服务端。
  // 契约：字段可选、3~6 位数字；没有/非法 → **整个省略**，绝不发空串或猜的值。
  const refCode = refCodeFromConfig();
  try {
    const r = await fetch(API_BASE + "/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        device_id: DEVICE_ID,
        device_name: os.hostname() || "dsh-bridge",
        pub_key: pubKey,
        machine_fp: MACHINE_FP, // v6 同机识别:服务端据此自动顶替旧设备(重装不再被设备数卡死)
        // 安装约定(服务端存到设备行,用于区分「市场安装/自愈补装」与「安装器 npx」):
        //   install_source: npx(安装器注入) | plugin_market(插件拉起/自愈,默认) | unknown(白名单外)
        install_source: INSTALL_SOURCE,
        install_version: INSTALL_VERSION,
        // v15 宿主版本(由插件注入;老插件不注入 → 空串 = 未上报)。服务端 devices.harness_version。
        // 与 install_version 是两个不同的数:前者是"插件版本",这个是"DeepSeek Harness 版本"。
        harness_version: HARNESS_VERSION,
        ...(refCode ? { ref_code: refCode } : {}),
        host_os: process.platform,
        host_arch: process.arch
      })
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 201 || r.status === 200) {
      clearBindError();
      persistBridgeState({ device_id: DEVICE_ID, account_bound_at: Date.now(), phase: "bound" });
      console.log(`[bridge] ✅ 设备已登记到账号: ${DEVICE_ID}`);
      // v18 契约 §4.2：201 响应带 locked —— 但**不据此跳过隧道连接**（旧中继不做准入检查，
      // 直接跳过会让老中继下的用户被误锁）。锁定以 router 的 tunnel-register-err 为准。
      if (d.locked === true) {
        console.log("[bridge] 服务端标记本机已超额（等 router 准入结论）…");
      }
      return { status: "ok" };
    }
    if (r.status === 409) {
      const code = d.error?.code || "";
      const message = d.error?.message || "绑定冲突";
      const policy = d.policy && typeof d.policy === "object" ? d.policy : {};
      // 详情一律带 device_id；plan/limit/upgrade_to 有才写（没有就不硬编造，面板按缺省文案兜底）
      const details = {
        device_id: DEVICE_ID,
        ...(d.error?.plan || policy.plan ? { plan: d.error?.plan || policy.plan } : {}),
        ...(Number.isFinite(Number(d.error?.limit ?? policy.limit)) ? { limit: Number(d.error?.limit ?? policy.limit) } : {}),
        ...(d.error?.upgrade_to || policy.upgrade_to ? { upgrade_to: d.error?.upgrade_to || policy.upgrade_to } : {})
      };
      if (code === "device_bind_cap" || code === "machine_already_bound") {
        // 永久性失败（用户不解绑就不会自愈）→ 专用退出码，watcher 按指数退避重拉（契约 §6.3/§6.4）：
        //   · device_bind_cap       = 按套餐/防滥用硬上限，已绑定条数满了；
        //   · machine_already_bound = 同一台电脑上已有另一份实例占位（2026-11-14 先到先得），
        //                            必须由用户在手机端「管理电脑」解绑后才轮到这份登记。
        persistBindError({ code, status: 409, message, ...details });
        if (code === "machine_already_bound") {
          console.error(`[bridge] 这台电脑已有另一份 dsh-remote 在运行，本实例注册不上来：${message}`);
          console.error("[bridge] 若要用这一份：先关掉另一份实例，并在手机端「管理电脑」解绑那台设备后再重试。");
          console.error("[bridge] 这是服务端的「先到先得」策略，不是网络问题；守护会按指数退避自动重试，解绑后自动恢复。");
        } else {
          console.error(`[bridge] 设备绑定已达上限：${message}`);
          console.error("[bridge] 这是按套餐设定的防滥用硬上限（不是网络问题），本机不会反复空撞接口。");
          console.error("[bridge] 请在手机端「管理电脑」解绑不再使用的设备；守护会按指数退避自动重试，解绑后自动恢复。");
        }
        process.exit(DEVICE_BIND_CAP_EXIT_CODE);
      }
      if (code === "device_limit_exceeded" || code === "device_locked") {
        // 旧版服务端 409 device_limit_exceeded / 新契约 device_locked：**不再 exit(1) 空转**，
        // 交给解锁轮询等待（向后兼容，契约 §6.2）。旧服务端不返回 limit，从文案里尽力解析。
        const limitFromMsg = (() => {
          const m = /(?:最多|上限|超过)[^\d]{0,6}(\d+)\s*台/.exec(String(message));
          return m ? Number(m[1]) : null;
        })();
        const locked = normalizeLockedInfo({
          message,
          plan: d.error?.plan || policy.plan,
          limit: d.error?.limit ?? policy.limit ?? limitFromMsg,
          upgrade_to: d.error?.upgrade_to || policy.upgrade_to || "pro_max"
        });
        console.error(`[bridge] 本机设备额度已满（${code}）：${message}`);
        return { status: "locked", locked };
      }
      persistBindError({ code: code || "device_conflict", status: 409, message, ...details });
      console.error(`[bridge] 设备 ${DEVICE_ID} 绑定失败(${code || 409}): ${message}`);
      process.exit(1);
    }
    persistBindError({ code: d.error?.code || `http_${r.status}`, status: r.status, message: d.error?.message || "设备登记失败", device_id: DEVICE_ID });
    console.warn(`[bridge] 设备登记失败(${r.status}): ${d.error?.message || "未知错误"}(手机端设备列表可能看不到本设备)`);
  } catch (e) {
    persistBindError({ code: "api_unreachable", message: `无法连接账号 API: ${e.message}`, device_id: DEVICE_ID });
    console.warn(`[bridge] 无法连接账号 API ${API_BASE}: ${e.message}(手机端设备列表可能看不到本设备)`);
  }
  return { status: "failed" };
}

/* ══════════════════════════════════════════════════════════════════════════════
 * 「设备被超额锁定」等待态（契约 docs/device-overquota-lock-contract.md §6）
 *
 * 触发：router 回 `tunnel-register-err code=device_locked`（服务端按套餐额度判定本机不可用），
 *      或旧版服务端 409 `device_limit_exceeded`。
 * 行为（**不退出进程**——旧实现 exit(1)，watcher 每 10s 重拉、每 10s 撞一次，用户侧表现为
 *      "设备列表里能看到这台电脑但永远连不上"，日志还被刷屏）：
 *   ① 关掉当前隧道，写状态 phase=locked + locked 详情（面板据此显示升级引导）；
 *   ② 每 30s `GET /api/devices`（Bearer token）找本机 device_id：
 *        · locked === false → 清 locked 状态、立即 connectTunnel 重连；
 *        · 行不存在（用户在手机端解绑了这台）→ registerDeviceInAccount 后重连；
 *        · 仍 locked → 继续等。
 *   ③ **轮询期间不重连隧道、不发心跳**（本模块只在 ws 已关闭后启动轮询；close 处理器
 *      看到 lockedWait.active 会直接 return，不排重连）。
 * ══════════════════════════════════════════════════════════════════════════════ */

/** 解锁轮询间隔（契约 §6.1：30s）。测试/诊断可用 DSH_BRIDGE_LOCK_POLL_MS 压缩。 */
export const DEVICE_LOCKED_POLL_MS = 30_000;
function lockedPollIntervalMs() {
  const n = Number(process.env.DSH_BRIDGE_LOCK_POLL_MS);
  return Number.isFinite(n) && n >= 20 ? Math.floor(n) : DEVICE_LOCKED_POLL_MS;
}

/** 进程内等待态（同一时刻只允许一份轮询；测试钩子可读）。 */
const lockedWait = { active: false, timer: null, token: "", detail: null, polls: 0, warnedUnknown: false };

/** 整理 locked 详情：字段可能来自 frame（message/plan/limit/upgrade_to）、409 error 或 policy。 */
export function normalizeLockedInfo(src = {}, fallback = {}) {
  const pick = (k) => (src[k] !== undefined && src[k] !== null && src[k] !== "" ? src[k] : fallback[k]);
  const limitRaw = pick("limit");
  const limit = Number.isFinite(Number(limitRaw)) && Number(limitRaw) >= 0 ? Number(limitRaw) : null;
  return {
    message: String(pick("message") || ""),
    plan: String(pick("plan") || ""),
    limit,
    upgrade_to: String(pick("upgrade_to") || pick("upgradeTo") || "pro_max")
  };
}

/** 面向用户的可操作中文日志（这就是他们唯一能看到的解释：为什么手机连不上）。 */
function logLockedHelp(info) {
  const detail = normalizeLockedInfo(info);
  const limitTxt = detail.limit !== null && detail.limit >= 0 ? `${detail.limit} 台设备` : "套餐额度内的设备";
  console.error("[bridge] 🔒 本机已被锁定（超出当前套餐的设备额度），暂时无法连上中继。");
  if (detail.message) console.error(`[bridge] 服务端说明：${detail.message}`);
  console.error(`[bridge] 当前套餐（${detail.plan || "free"}）可同时使用 ${limitTxt}；本机排在额度之外。`);
  console.error("[bridge] 处理办法（二选一，任一步完成后本机会自动恢复，不需要重启）：");
  console.error("[bridge]   ① 打开手机端「管理电脑」，解绑不再使用的设备（先绑定的优先可用）→ 本机自动解锁；");
  console.error(`[bridge]   ② 升级 ${detail.upgrade_to === "pro_max" ? "Pro Max 会员" : String(detail.upgrade_to).toUpperCase()} → 可多台设备同时使用。`);
  console.error(`[bridge] 已进入自动等待：每 ${Math.round(lockedPollIntervalMs() / 1000)} 秒检查一次解锁状态，期间不重连、不占用中继。`);
}

/** 只有 `{status:"ok"}` 的登记才算登记成功（其余状态留给调用方决定下一步）。 */
function registrationOk(reg) { return Boolean(reg && reg.status === "ok"); }

/**
 * 进入（或刷新）「设备被锁定」等待态。幂等：已在等待时只更新详情，不重复打日志、不重复排轮询。
 * @param {string} token 当前可用 JWT（轮询解锁用）
 * @param {object} info  {message, plan, limit, upgrade_to}
 */
function enterLockedWait(token, info) {
  stopMesh();
  const detail = normalizeLockedInfo(info || {});
  if (token) lockedWait.token = token;
  lockedWait.detail = detail;
  persistBridgeState({ device_id: DEVICE_ID, phase: "locked", locked: detail, last_error: null });
  // .bind-error.json 同步一份：面板即使读不到状态文件（旧版 bridge 状态 / 文件被删）也能识别
  persistBindError({
    code: "device_locked",
    message: detail.message || "本机已被锁定（超出当前套餐设备额度）",
    device_id: DEVICE_ID,
    ...(detail.plan ? { plan: detail.plan } : {}),
    ...(detail.limit !== null ? { limit: detail.limit } : {}),
    ...(detail.upgrade_to ? { upgrade_to: detail.upgrade_to } : {})
  });
  if (lockedWait.active) return; // 已在等待：只刷新详情
  lockedWait.active = true;
  lockedWait.polls = 0;
  lockedWait.warnedUnknown = false;
  logLockedHelp(detail);
  scheduleLockedPoll();
}

/** 排下一拍解锁检查（不 unref：bridge 必须靠这个定时器保持进程存活）。 */
function scheduleLockedPoll() {
  if (!lockedWait.active) return;
  if (lockedWait.timer) { try { clearTimeout(lockedWait.timer); } catch { /* 已触发 */ } }
  lockedWait.timer = setTimeout(() => {
    lockedWait.timer = null;
    lockedPollTick().catch((e) => {
      console.log(`[bridge] 解锁检查异常：${e.message}；稍后再试`);
      scheduleLockedPoll();
    });
  }, lockedPollIntervalMs());
}

/**
 * 锁定等待、通知上报共用的设备续签。常规 resolveToken() 失败会退出进程，
 * 这里单次失败只影响当前请求。
 */
async function refreshDeviceToken(onDenied) {
  if (!PHONE || !PASSWORD) return "";
  try {
    const r = await fetch(API_BASE + "/api/device-login", {
      method: "POST",
      signal: AbortSignal.timeout(6000),
      redirect: "error",
      headers: { "content-type": "application/json", ...(process.env.DSH_BRIDGE_SECRET ? { "x-dsh-bridge-secret": process.env.DSH_BRIDGE_SECRET } : {}) },
      body: JSON.stringify({ phone: PHONE, email: PHONE, password: PASSWORD, device_id: DEVICE_ID })
    });
    if (r.status === 401 || r.status === 403) onDenied?.();
    const d = await r.json().catch(() => ({}));
    return r.status === 200 && d.token ? d.token : "";
  } catch { return ""; }
}

/** 解锁（或设备行已不存在且重新登记成功）→ 退出等待态并立即重连隧道。 */
function resumeTunnelFromLock(token) {
  if (!lockedWait.active) return;
  lockedWait.active = false;
  if (lockedWait.timer) { try { clearTimeout(lockedWait.timer); } catch { /* 已触发 */ } }
  lockedWait.timer = null;
  lockedWait.detail = null;
  lockedWait.polls = 0;
  lockedWait.warnedUnknown = false;
  clearBindError();
  persistBridgeState({ device_id: DEVICE_ID, phase: "connecting", locked: null, last_error: null });
  tunnelRetry = 0;
  consecutive4000 = 0;
  console.log("[bridge] 🔓 锁定已解除，重新连接中继…");
  connectTunnel(token || lockedWait.token);
}

/**
 * 一拍解锁检查：`GET /api/devices` → 判断本机是否恢复可用。
 * 任何失败都不退出进程（网络/服务端抖动只是"这一拍没结论"），排下一拍继续。
 */
async function lockedPollTick() {
  if (!lockedWait.active) return;
  lockedWait.polls += 1;
  const intervalMs = lockedPollIntervalMs();
  const retryLater = (why) => {
    if (why) console.log(`[bridge] 解锁检查：${why}；${Math.round(intervalMs / 1000)} 秒后再试`);
    scheduleLockedPoll();
  };
  let status = 0;
  let body = null;
  try {
    const r = await fetch(API_BASE + "/api/devices", { headers: { authorization: `Bearer ${lockedWait.token}` } });
    status = r.status;
    body = await r.json().catch(() => null);
  } catch (e) {
    return retryLater(`无法连接账号 API（${e.message}）`);
  }
  if (!lockedWait.active) return;
  if (status === 401) {
    const fresh = await refreshDeviceToken();
    if (fresh) {
      lockedWait.token = fresh;
      console.log("[bridge] 等待期间登录凭证已刷新，继续检查解锁状态。");
      return retryLater("");
    }
    return retryLater("登录凭证已失效（401），请在面板重新登录后重启后台服务");
  }
  if (status !== 200 || !body || typeof body !== "object") {
    return retryLater(`服务端返回 ${status || "无响应"}`);
  }
  const rows = Array.isArray(body.devices) ? body.devices : [];
  const policy = body.policy && typeof body.policy === "object" ? body.policy : {};
  if (policy.plan || Number.isFinite(Number(policy.limit))) {
    // 解绑/升级后 policy 会实时变化：同步刷新等待详情（面板的「可同时使用 N 台」跟着变）
    const merged = normalizeLockedInfo({}, {
      ...lockedWait.detail,
      ...(policy.plan ? { plan: policy.plan } : {}),
      ...(Number.isFinite(Number(policy.limit)) ? { limit: Number(policy.limit) } : {}),
      ...(policy.upgrade_to ? { upgrade_to: policy.upgrade_to } : {})
    });
    if (JSON.stringify(merged) !== JSON.stringify(lockedWait.detail)) {
      lockedWait.detail = merged;
      persistBridgeState({ device_id: DEVICE_ID, phase: "locked", locked: merged, last_error: null });
    }
  }
  const row = rows.find((d) => d && String(d.id || d.device_id || "") === DEVICE_ID);
  if (!row) {
    console.log("[bridge] 解锁检查：本机设备行已不存在（可能已在手机端解绑）→ 重新登记后重连…");
    const reg = await registerDeviceInAccount(lockedWait.token);
    if (registrationOk(reg)) { resumeTunnelFromLock(lockedWait.token); return; }
    if (reg && reg.status === "locked") { enterLockedWait(lockedWait.token, reg.locked); }
    return scheduleLockedPoll();
  }
  if (row.locked === false) {
    console.log("[bridge] ✅ 解锁检查：本机已恢复可用 → 立即重连中继…");
    resumeTunnelFromLock(lockedWait.token);
    return;
  }
  if (row.locked !== true && !lockedWait.warnedUnknown) {
    lockedWait.warnedUnknown = true;
    console.log("[bridge] 解锁检查：服务端未返回本机锁定状态（可能是旧版服务端），继续等待；长期不恢复请升级后台运行环境。");
  }
  scheduleLockedPoll();
}

/** 测试钩子：读取等待态（不改变行为）；用例据此断言「不退出 + 在轮询 + 解锁后重连」。 */
export function __lockedWaitStateForTest() {
  return { active: lockedWait.active, polls: lockedWait.polls, detail: lockedWait.detail ? { ...lockedWait.detail } : null, hasTimer: Boolean(lockedWait.timer) };
}


let mesh = null;
function stopMesh() {
  mesh?.stop();
  mesh = null;
}

function connectTunnel(token) {
  const endpoint = tunnelEndpoint(TUNNEL_URL);
  const scope = createFrameScope(false);
  if (meshSupported({ apiBase:API_BASE, endpoint, encrypted:e2ee.enabled })) {
    pushSession ??= deviceSession(token);
    mesh ??= startMesh({
      deviceId:DEVICE_ID, apiBase:API_BASE, caps:e2ee.caps(),
      tokenProvider:() => pushSession.tokenProvider("mesh"),
      createScope:createFrameScope, receive:createTunnelFrameDispatcher,
      makeSender:options => makePrioritySender({ ...options, ...tunnelBulkOptionsFromEnv() }),
    });
  }
  // maxPayload 必须显式给:ws 客户端默认 100MiB,而 router→bridge 的单帧不分块,
  // 大文件上传的 base64 请求体可以顶到 89.5MB(见 TUNNEL_WS_MAX_PAYLOAD 注释)。
  const ws = new WebSocket(endpoint, TUNNEL_WS_OPTIONS);
  // 控制帧优先(见 makePrioritySender 上方长注释):旧实现把 16MB 响应在同一个 tick 里
  // 全灌进 ws 队列,ws-open 回包被埋在后面 → router 20s 超时。新发送器给控制帧留快车道,
  // 并用 bufferedAmount 高水位限制"已入队未发送"的字节量。
  const sender = makePrioritySender({
    rawSend: (s) => { if (ws.readyState === WebSocket.OPEN) ws.send(s); },
    bufferedAmount: () => ws.bufferedAmount,
    ...tunnelBulkOptionsFromEnv()
  });
  // 把两个**进程内**能力挂到 send 函数上（不是协议字段）：
  //   · stats() —— B0 慢响应日志/排障要报"队头有多厚"（queued/queuedBytes）；
  //   · drop(id) —— B2 取消：手机已放弃的响应，剩余分片不许再占隧道。
  // 用函数属性而不是改 handleXxx 签名，是为了不影响 DataChannel 那条调用路径
  // （`toSender` 对函数输入原样返回，属性自然带得过去）。
  const send = Object.assign(sender.send, { stats: sender.stats, drop: sender.drop });
  let heartbeat;
  let pongReceived = true;
  let missedPongs = 0;
  let pingSentAt = 0;
  let rttEma = null;

  ws.on("open", () => {
    tunnelRetry = 0;
    console.log(`[bridge] 隧道已连 ${endpoint},注册 ${DEVICE_ID}...`);
    persistBridgeState({ device_id: DEVICE_ID, phase: "connecting" }); // 新一轮连接:上一轮的成功记录已过期
    try {
      // caps:bridge E2EE 能力上报(§6.2/§7.1;router 纯透传)。enabled=false → 空数组(明文回退)
      ws.send(JSON.stringify({ type: "tunnel-register", deviceId: DEVICE_ID, token, name: os.hostname() || "dsh-bridge", caps: e2ee.caps() }));
    } catch (e) { console.log(`[bridge] 注册发送失败: ${e.message}`); }
    // 心跳用「可重排的 setTimeout 链」，而不是 setInterval：间隔与判定窗口都要按 RTT /
    // 事件循环延迟逐拍自适应（见 adaptiveHeartbeat 长注释）。
    const beat = () => {
      heartbeat = null;
      // 自证存活:每一拍(节流 ≥10s)刷新状态文件里的 pid/heartbeat_at —— 插件用它做
      // 「state.pid 活着 + heartbeat 新鲜」的第二判据,不依赖按镜像名扫描进程。
      // 放在判定之前:即使这一拍即将判死重连,只要进程还活着,状态文件就该是新鲜的。
      stampBridgeHeartbeat();
      const plan = adaptiveHeartbeat({
        pongReceived,
        missedPongs,
        rttMs: rttEma,
        eventLoopLagMs: currentEventLoopLagMs(),
        baseIntervalMs: TUNNEL_HEARTBEAT_MS,
        baseMaxMissed: HEARTBEAT_MAX_MISSED_PONGS,
        maxMissedCap: HEARTBEAT_MAX_MISSED_CAP,
        adaptive: HEARTBEAT_ADAPTIVE
      });
      missedPongs = plan.missedPongs;
      pongReceived = false;
      if (plan.terminate) {
        console.log(`[bridge] 隧道连续 ${missedPongs} 次心跳无响应(窗口 ${plan.maxMissed} 拍${plan.reasons.length ? ", " + plan.reasons.join("+") : ""}),主动重连...`);
        try { ws.terminate(); } catch { /* 已关闭 */ }
        return;
      }
      if (missedPongs > 0) {
        console.log(`[bridge] 隧道心跳无响应(${missedPongs}/${plan.maxMissed}${plan.reasons.length ? ", " + plan.reasons.join("+") : ""}),继续探测...`);
      }
      pingSentAt = Date.now();
      try { ws.ping(); } catch { try { ws.terminate(); } catch { /* 已关闭 */ } return; }
      heartbeat = setTimeout(beat, plan.intervalMs);
    };
    heartbeat = setTimeout(beat, TUNNEL_HEARTBEAT_MS);
  });
  ws.on("pong", () => {
    pongReceived = true;
    missedPongs = 0;
    if (pingSentAt > 0) {
      const rtt = Date.now() - pingSentAt;
      pingSentAt = 0;
      rttEma = rttEma === null ? rtt : Math.round(rttEma * 0.7 + rtt * 0.3);
    }
  });
  // 🔴 2026-11-08（P0-1）：接收器是**连接级单实例**（见 createTunnelFrameDispatcher 注释）。
  //   以前这条 handler 里每收到一条消息就 new 一个 makeFrameReceiver() ⇒ 跨消息 `__chunk`
  //   永远拼不齐 ⇒ 中继方向的大帧（大请求体等）被静默丢弃。
  const onTunnelMessage = createTunnelFrameDispatcher((frame) => {
    if (frame?.type === "tunnel-register-ok") {
      pushSession?.adopt(token);
      // 记下中继声明的追加帧能力(旧中继不带 caps → 空集合 → 退回整包缓冲,见 routerCaps 注释)
      routerCaps.clear();
      for (const c of Array.isArray(frame.caps) ? frame.caps : []) routerCaps.add(String(c));
      // 中继注册成功 = 手机端此刻真的能进这台电脑:面板据此把阶段推进到 online(已连接 ✅)
      persistBridgeState({ device_id: DEVICE_ID, tunnel_registered_at: Date.now(), phase: "online", last_error: null });
      console.log(`[bridge] ✅ router 注册成功: ${DEVICE_ID},等待手机访问 /remote/${DEVICE_ID}/`);
      return;
    }
    if (frame?.type === "tunnel-register-err") {
      if (frame.code === "device_locked") {
        // 契约 §6.1：服务端按套餐额度判定本机不可用。**不退出进程**，关掉这条隧道后进入
        // 解锁轮询（30s 一次 GET /api/devices）；期间不重连、不发心跳（close 处理器见等待态直接 return）。
        enterLockedWait(token, { message: frame.message, plan: frame.plan, limit: frame.limit, upgrade_to: frame.upgrade_to });
        try { ws.close(4009, "device locked"); } catch { /* 对端可能已经关了 */ }
        return;
      }
      persistBridgeState({ phase: "error", last_error: { code: frame.code || "register_err", message: frame.message || "router 拒绝注册" } });
      console.error(`[bridge] router 拒绝注册: ${frame.code} ${frame.message || ""}`);
      return;
    }
    scope(send, frame).catch(() => console.log("[bridge] 隧道帧处理失败"));
  });
  ws.on("message", (raw) => {
    try {
      onTunnelMessage(raw);
    } catch (e) { console.log(`[bridge] 隧道帧错误: ${e.message}`); }
  });
  ws.on("close", (code, reason) => {
    routerCaps.clear(); // 换中继/断线:能力重新协商,期间一律退回保守行为
    if (heartbeat) { try { clearTimeout(heartbeat); } catch { /* 忽略 */ } }
    heartbeat = null;
    sender.close(); // 丢掉未发分片,别让重连后的新连接接到旧响应的剩余部分
    console.log(`[bridge] 隧道断开(code=${code}${reason ? ", " + reason : ""})`);
    scope.close();
    if (code === 4003 || code === 4000) stopMesh();
    // 锁定等待中：**不排重连**（契约 §6.1 要求轮询期间不重连隧道）。解锁后由
    // resumeTunnelFromLock 统一重连一次，避免这里每 2s 再撞一次必然被拒的注册。
    if (lockedWait.active) {
      console.log("[bridge] 当前处于「设备被锁定」等待态，暂不重连中继（解锁后自动恢复）。");
      return;
    }
    // C2 + C5：4000（被同 deviceId 的新连接顶掉）走长退避/退出；其余走 2/4/8/10s + 抖动。
    const plan = reconnectPlan({ code, retry: tunnelRetry, consecutive4000 });
    consecutive4000 = plan.consecutive4000;
    tunnelRetry += 1;
    if (plan.exit) {
      // 连续两次被顶 = 本机确实还有另一个 bridge 在同一 deviceId 上活着。再重连只会把它再顶一次，
      // 所以让位：用专用退出码退出，watcher 据此暂停拉起（见 dsh-setup.mjs 的 DUPLICATE_INSTANCE_EXIT_CODE）。
      console.error("[bridge] 检测到同 deviceId 的另一个 bridge，本实例退出（连续 2 次被顶，不再重连以免互踢）。");
      console.error("[bridge] 若这是升级/重装留下的旧实例：重启一次 dsh web（或运行 dsh-remote doctor）即可只保留一个。");
      try { closeAllWsSessions(); } catch { /* 已关闭 */ }
      process.exit(DUPLICATE_INSTANCE_EXIT_CODE);
    }
    if (plan.reason === "duplicate-backoff") {
      console.log(`[bridge] 本实例被同 deviceId 的新连接顶替，${Math.round(plan.delayMs / 1000)}s 后再试（期间不重连，避免互踢）...`);
    } else {
      console.log(`[bridge] ${Math.round(plan.delayMs / 1000)}s 后重连...`);
    }
    setTimeout(async () => {
      // 通知轮询可能已换过同账号的设备票，避免隧道过期重连又登录一次。
      const fresh = code === 4003 ? await pushSession?.replacementFor(token) : "";
      connectTunnel(code === 4003 ? fresh || await resolveToken(true) : token);
    }, plan.delayMs);
  });
  ws.on("error", (e) => console.log(`[bridge] 隧道错误: ${e.message || ""}`));
}

let appPair = null;

// The local plugin generates a fresh P-256 public key per QR. Both processes
// derive the same secret, but neither writes it to disk. Restart invalidates
// previous grants. The existing web intro protocol remains independent.
export function createAppPair(dir, deviceId) {
  const local = createECDH("prime256v1");
  const pub = local.generateKeys("base64url", "compressed");
  const file = path.join(dir, ".app-pair-v1.json");
  return {
    pairing: { pub, device: deviceId },
    redeem(id, service) {
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(id) ||
          !service?.enabled || !Buffer.isBuffer(service.mk) || service.mk.length !== 32) return null;
      let secret, key;
      const used = file + "." + randomBytes(12).toString("hex");
      try {
        const raw = fs.readFileSync(file, "utf8");
        const grant = JSON.parse(raw);
        const now = Date.now();
        if (grant.id !== id || grant.deviceId !== deviceId || !Number.isSafeInteger(grant.expires) ||
            grant.expires <= now || grant.expires > now + 120000) return null;
        fs.renameSync(file, used);
        if (fs.readFileSync(used, "utf8") !== raw) return null;
        secret = local.computeSecret(Buffer.from(grant.pub, "base64url"));
        const info = Buffer.from(JSON.stringify(["dsh-app-pair-v1", deviceId, service.salt, service.epoch]));
        key = Buffer.from(hkdfSync("sha256", secret, Buffer.from(id, "base64url"), info, 32));
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(info);
        const sealed = Buffer.concat([cipher.update(service.mk), cipher.final(), cipher.getAuthTag()]);
        return { v: 1, iv: iv.toString("base64url"), sealed: sealed.toString("base64url") };
      } catch {
        return null;
      } finally {
        key?.fill(0);
        secret?.fill(0);
        try { fs.rmSync(used, { force: true }); } catch { /* 已消费 */ }
      }
    }
  };
}

/**
 * E2EE 启动初始化(账号模式):拉取服务端参数 → 用本机账号密码派生 MK(仅内存)。
 * 任何一步不满足都禁用 E2EE(reason 记录),bridge 走原 v1 明文路径,不影响隧道。
 * 启用结果写入 relayDir/.e2ee-state.json(供 Phase-4 UI 读取:{enabled, reason, ...})。
 * 状态文件路径策略:显式 DSH_BRIDGE_CONFIG / DSH_BRIDGE_E2EE_STATE 时落盘(生产必设),
 * 否则只打日志(避免污染仓库/非托管目录)。
 */
async function initE2ee(token) {
  const cfg = loadLocalConfig();
  const localMode = Boolean(process.env.DSH_BRIDGE_LOCAL_KEY); // 自建模式不启用(§6.6)
  const userDisabled = process.env.DSH_BRIDGE_E2EE === "0" || cfg.e2ee === false;
  const allowed = !localMode && !userDisabled;
  // 密码与 device-login 同源:env 优先,其次 .dsh-config.json(本机 0600 保存的账号密码)
  const password = PASSWORD || (typeof cfg.password === "string" && cfg.password ? cfg.password : "");
  e2ee = await E2eeService.init({ apiBase: API_BASE, token, password, allowed });
  const st = e2ee.state();
  const stateFileDir = process.env.DSH_BRIDGE_E2EE_STATE || path.dirname(CONFIG_PATH);
  if (process.env.DSH_BRIDGE_CONFIG || process.env.DSH_BRIDGE_E2EE_STATE) {
    try { appPair = st.enabled ? createAppPair(stateFileDir, DEVICE_ID) : null; } catch { appPair = null; }
    writeE2eeStateFile(stateFileDir, { enabled: st.enabled, reason: st.reason, profile: st.profile, epoch: st.epoch,
      caps: e2ee.caps(), pairing: appPair?.pairing });
  }
  if (st.enabled) {
    // ── E2EE 会话持久化（2026-10-23）────────────────────────────────────────────
    // 生产事故：bridge 重启/崩一次，手机端保存的 sessId 就全成死票（每个请求 502
    // unknown_session、每条数据 WS 1008），用户必须回设备列表重新解锁（实测某设备 3964 次）。
    // 方案：把会话材料（SHK/saltH/verified/ctrl 计数）用 MK 派生的 storeKey 做 AES-256-GCM
    // 加密后落 relay 数据目录 .e2ee-sessions.enc（0600，原子写），启动时解密恢复 ——
    // 文件里没有 MK/密码/密钥，明文不存在于磁盘。详见 e2ee-client.mjs「会话持久化」段。
    // 落盘条件与状态文件同源：受管安装或显式给了配置目录（仓库里直接跑不写工作区）。
    const storeDir = process.env.DSH_BRIDGE_E2EE_STORE_DIR
      || ((process.env.DSH_BRIDGE_CONFIG || process.env.DSH_BRIDGE_E2EE_STATE || IS_MANAGED_INSTALL) ? stateFileDir : "");
    const storeEnabled = process.env.DSH_BRIDGE_E2EE_SESSIONS !== "0";
    const store = e2ee.attachStore(storeDir, { enabled: storeEnabled });
    if (store.restored > 0) {
      console.log(`[bridge] 🔓 已恢复 ${store.restored} 个 E2EE 会话(加密落盘;安全策略=v2：全部标记「需重新握手」，不复用旧计数)`);
    }
    if (store.discarded) {
      // 丢弃 = 手机手里的旧票必然对不上：后续 ws-open/HTTP 会带 retryable 的 rehandshake 信号，
      // 手机自动重建会话而不是让用户去输密码。
      console.log(`[bridge] E2EE 会话存储已作废(${store.discarded})，手机端将自动重新握手`);
    }
    if (storeDir && storeEnabled) {
      console.log(`[bridge] 🔒 E2EE 已启用(caps=[${e2ee.caps().join(",")}], profile=${st.profile}, epoch=${st.epoch});MK 仅驻内存,会话库加密落盘`);
    } else {
      console.log(`[bridge] 🔒 E2EE 已启用(caps=[${e2ee.caps().join(",")}], profile=${st.profile}, epoch=${st.epoch});MK 仅驻内存(会话库未落盘)`);
    }
  } else {
    console.log(`[bridge] e2ee 未启用(${st.reason}) → 明文 v1 路径照常(能力不上报)`);
  }
}

/**
 * 启动微信通道(控制面 + 已绑定时的事件通知/入站长轮询)。
 *
 * ★ 为什么**不 await**、且放在 connectTunnel 之后:
 *   微信侧是"锦上添花"的能力(发通知)。它必须**永远不能**拖慢或拖挂远程访问本身 ——
 *   所以先让隧道连上,再 fire-and-forget 起微信;任何异常只记日志,不冒泡、不 exit。
 *   与 e2ee/mobile-adapter 的定位一致:主链路优先。
 */
/** 给没自带前缀的微信日志补上 `[wechat] `;已带的原样返回(避免双重前缀)。 */
function tagWeChat(m) {
  const s = String(m);
  return s.startsWith("[") ? s : `[wechat] ${s}`;
}

/**
 * 微信通道的档位来源(免费/付费分层)。
 *
 * 取值 = 账号的**生效套餐**,服务端只有三种:free / pro / pro_max
 * (见企业端 auth.js 的 PLAN_PRIORITY;试用期服务端已折算成 pro,这里不必自己判断)。
 *
 * ★ 返回**两种契约**(见 docs/entitlements-contract.md §5/§6.1):
 *   · 服务端 `/api/me` 带了 `entitlements`(后台可配置的权益包)→ 返回**对象**
 *     `{plan, caps, limits, rev}`,runtime 以它为准判定能力 —— 这样「后台改配置 = 用户侧实时生效」
 *     才成立(无需发版)。caps/limits **原样透传**:权限判定以服务端为唯一真相源,
 *     客户端任何"二次加工/本地过滤"都会让展示与判定分叉,也会让后台配置失效(红线 §8.1/§8.2)。
 *   · 服务端**没带** `entitlements`(灰度期的旧服务端)→ 保持今天的行为、返回**字符串**档位:
 *     runtime 有上次的包就继续用它,一份包都没有才按内置表解析。新旧服务端都要能跑,
 *     所以这里不能只认新契约。
 *
 * ⚠️ 取不到时返回**空串**,而不是 "free":空串让 runtime 沿用上次成功取到的档位。
 *    一次网络抖动就把付过钱的用户降级成免费、还提示他去升级,比多给几分钟权限糟糕得多。
 * ⚠️ 自建部署直接给最高档:用户跑的是自己的服务器,不存在"会员"这回事,
 *    不能拿 SaaS 的分层去卡自建用户。
 */
/**
 * 档位查询专用的 token 缓存(理由见 resolveWechatTier 里的注释)。
 * TTL 取 5 分钟:远小于 JWT 有效期,又足以把「每 10 分钟一次定时校准 + 被拒即重查」
 * 全部挡在网络之外 —— 不缓存的话,免费用户连着发几条消息就会触发一串 device-login。
 */
const WECHAT_TIER_TOKEN_TTL_MS = 5 * 60_000;
let WECHAT_TIER_TOKEN = { value: "", at: 0 };
/**
 * 最近一次 `/api/me` 的账号快照(查档位时顺手记下来)。
 *
 * 为什么需要:微信通道要做"会员临近到期"提醒,而它**不该再单独打一次** `/api/me` ——
 * 档位每 10 分钟本来就会查一次,顺手记住即可。查失败时**保持上次的值**(与档位同一策略:
 * 一次网络抖动不该让提醒凭空消失或变成乱猜)。
 */
let WECHAT_ACCOUNT_SNAPSHOT = null;
/** 供微信通道取账号快照(到期提醒用)。没查过就返回 null → 上层什么都不发。 */
async function wechatAccountInfo() {
  return WECHAT_ACCOUNT_SNAPSHOT;
}

async function resolveWechatTier() {
  if (process.env.DSH_BRIDGE_LOCAL_KEY) return "pro_max";
  try {
    // ⚠️ `resolveToken()` **不带缓存**:账号模式下每调一次就重新 device-login 一次
    //    (见它的第一行,只有 DSH_BRIDGE_TOKEN / 自建模式才短路)。
    //    而档位会被反复查询:每 10 分钟一次定时校准 + 免费用户**每次被拒**都重查(最快 5 秒一次)。
    //    拿它直接查 = 用户连着发几条消息就把自己打到登录限流里 —— 而 /api/device-login
    //    是**按出口 IP 限流**的(15 分钟 5 次),连累的不只是他自己。
    //    所以这里自己缓存 token。
    const now = Date.now();
    if (!WECHAT_TIER_TOKEN.value || now - WECHAT_TIER_TOKEN.at > WECHAT_TIER_TOKEN_TTL_MS) {
      const t = await resolveToken();
      if (!t) return "";
      WECHAT_TIER_TOKEN = { value: t, at: now };
    }
    const r = await fetch(`${API_BASE}/api/me`, {
      headers: { authorization: `Bearer ${WECHAT_TIER_TOKEN.value}` },
      signal: AbortSignal.timeout(6000)
    });
    // token 过期/被吊销 → 丢掉缓存,下一次查询重新登录(而不是一直拿坏 token 打)
    if (r.status === 401 || r.status === 403) {
      WECHAT_TIER_TOKEN = { value: "", at: 0 };
      return "";
    }
    if (!r.ok) return "";
    const j = await r.json().catch(() => null);
    const u = (j && j.user) || null;
    // 顺手记账号快照(到期提醒用)。⚠️ 只在**真拿到了 user** 时覆盖 —— 否则保持上次。
    if (u) {
      WECHAT_ACCOUNT_SNAPSHOT = {
        plan: String(u.plan || ""),
        plan_ends_at: u.plan_ends_at ?? null,
        trial_expires_at: u.trial_expires_at ?? null
      };
    }
    // ★ 服务端权益包(契约 §5):有它就返回对象,runtime 以服务端 caps/limits 为准。
    //
    // 🔴 判据是「`caps` 是**数组**」,**空数组也算给了**(2026-09-23 修):
    //   后台「明确清空」某档(契约 §4.1 的 `EMPTY_CAPS_VALUE`,下发即 `caps: []`)表达的是
    //   **这个档位什么能力都没有**。如果这里把空数组当成"没给",runtime 就会沿用上次那份包
    //   (一份都没有时回退**内置表**)—— 于是"我清空了 pro"变成"pro 拿回内置的一整套付费能力",
    //   比后台意图**更多**权限。那是 fail-open,方向正好反了(契约 §8 红线 2)。
    //   所以:数组(含空) = 权威;不是数组/字段缺失 = 这次没拿到 → 退回字符串契约沿用上次。
    const ent = j && j.entitlements;
    if (ent && typeof ent === "object" && Array.isArray(ent.caps)) {
      return {
        // plan 也原样取服务端的值;只有权益包里缺 plan 时才退回 user.plan(同一份真相的旧字段)。
        plan: String(ent.plan || (u && u.plan) || ""),
        caps: ent.caps,
        // ⚠️ limits 缺失时必须给 null,**不能补 `{}`**:runtime 里 `{}` 是"有效的一张限制表",
        //    于是 messages_per_month 读成 0 = 不限 → 免费用户当场变成无限额度(等于放权)。
        //    null 才会让 runtime 沿用上次的值 / 回退内置表 —— 缺字段绝不等于放开(契约 §8.2 fail-closed)。
        limits: ent.limits && typeof ent.limits === "object" ? ent.limits : null,
        rev: String(ent.rev || "")
      };
    }
    // 没有权益包(旧服务端 / 灰度期)→ 保持旧契约:只给档位字符串。
    // runtime 收到字符串后:有上次的包就继续用它,一份包都没有才按内置表解析(冷启动兜底)。
    return String((u && u.plan) || "");
  } catch {
    return "";
  }
}

/**
 * App 入口(免费用户越界时给的转化链接)。
 * 由账号 API 地址推导:去掉 `/relay-api` 再加 `/app/` —— 与插件半的 DEFAULT_APP_URL 同一约定
 * (https://host:port/relay-api → https://host:port/app/)。
 */
function wechatAppUrl() {
  return `${API_BASE.replace(/\/relay-api\/?$/, "")}/app/`;
}

let wechatRuntime = null;

/**
 * 微信事件通道要连的上游（**每次重连都会调一次**）。
 *
 * 行为：先顺手触发一次上游重发现（内部有 15s 冷却 + 单飞，反复调用不会打爆 lsof/探测），
 * 再返回**当下**的 UPSTREAM。这样宿主换端口时通道能自己跟上，而不必重启 bridge。
 */
function currentUpstreamForChannel() {
  void refreshUpstream("微信事件通道重连");
  return UPSTREAM;
}

/**
 * 推送上报（2026-11-05）：把"任务完成/需要拍板/出错"上报给 SaaS，由服务端规则引擎决定是否推送。
 *
 * 为什么放在这里有独立开关：它是**可选增强**，任何失败都不得影响远程访问主链路。
 * 真正的启动条件由 push-reporter 自己问服务端（`/api/push/public-key` 的 enabled+subscribed），
 * 本地只有 `DSH_PUSH_REPORT=0` 能强制关闭。
 */
let pushReporter = null;
let pushProbeTimer = null;
let pushProbeStopped = false;
let pushSession = null;

// 设备 JWT 由服务端校验。这里只读到期时间来安排续签，并拒绝串账号、跨登录态版本和回退。
// 上报和决策轮询共用一个懒续签任务，不启计时器，也不把设备票换成手机长会话。
export function createPushSession({ token, login, now = Date.now, fetchImpl = globalThis.fetch }) {
  function claims(value) {
    try {
      const c = JSON.parse(Buffer.from(value.split(".")[1], "base64url"));
      if (c.sub && Number.isSafeInteger(c.exp) && c.exp > 0) return c;
    } catch { /* 静态票据和旧版本没有可用的过期信息 */ }
    return null;
  }
  let current = claims(token), inFlight = null, retryAt = 0, denied = false, disabled = false;
  const usable = () => !denied && (!current || now() < current.exp * 1000) ? token : "";
  function adopt(value) {
    if (denied || !current || value === token) return;
    const next = claims(value);
    if (!next || next.exp <= current.exp || next.exp * 1000 <= now()) return;
    if (next.sub !== current.sub || (next.tv ?? 0) !== (current.tv ?? 0)) {
      denied = true;
      return;
    }
    token = value;
    current = next;
    retryAt = 0;
  }
  async function tokenProvider(purpose) {
    if (denied || (disabled && purpose !== "mesh") || !login || !current || now() < retryAt) return usable();
    const lifetimeMs = (current.exp - (current.iat || 0)) * 1000;
    const lead = Math.min(60000, Math.max(1000, lifetimeMs / 4));
    if (current.exp * 1000 - now() > lead) return token;
    if (!inFlight) {
      const before = token;
      inFlight = Promise.resolve()
        .then(() => login(() => { if (before === token) denied = true; }))
        .then(adopt, () => {})
        .finally(() => {
          if (before === token) retryAt = now() + 60000;
          inFlight = null;
        });
    }
    await inFlight;
    return usable();
  }
  return {
    adopt, tokenProvider,
    setDisabled(value) { disabled = value; },
    async replacementFor(old) {
      if (old === token && current && current.exp * 1000 <= now()) await tokenProvider();
      else await inFlight;
      return old !== token ? usable() : "";
    },
    // 明确拒绝有效票据时停止上报，不允许用保存的密码自动绕开撤销。
    async fetchImpl(url, options) {
      const response = await fetchImpl(url, options);
      if ((response.status === 401 || response.status === 403) && usable() &&
          options?.headers?.authorization === "Bearer " + token) denied = true;
      return response;
    }
  };
}

function deviceSession(token) {
  return createPushSession({
    token,
    login: !TOKEN && !process.env.DSH_BRIDGE_LOCAL_KEY && PHONE && PASSWORD ? refreshDeviceToken : null
  });
}

function startPushReporter(token) {
  if (String(process.env.DSH_PUSH_REPORT || "") === "0") {
    console.log("[push] 上报已禁用(DSH_PUSH_REPORT=0)");
    return;
  }
  try {
    if (pushReporter) return;
    pushSession ??= deviceSession(token);
    pushReporter = createPushReporter({
      apiBase: API_BASE,
      deviceId: DEVICE_ID,
      tokenProvider: pushSession.tokenProvider,
      fetchImpl: pushSession.fetchImpl,
      upstream: () => currentUpstreamForChannel(),
      cookie: harnessCookieOf,
      detail: String(process.env.DSH_PUSH_DETAIL || "") === "1",
      log: (level, message) => {
        try {
          if (level === "warn") console.warn(message);
          else console.log(message);
        } catch { /* 忽略 */ }
      }
    });
    // 用户可能先启动电脑、后用手机授权。仅未启动时重试，异步串行避免并发订阅。
    async function probe() {
      if (pushProbeStopped) return;
      try {
        const st = await pushReporter.start();
        if (pushProbeStopped) return;
        if (st?.reason === "disabled") pushSession.setDisabled(true);
        if (st?.started || st?.reason === "no_subscription") pushSession.setDisabled(false);
        if (st && st.started) {
          ensureApprovalCoordinator();
          startDecisionPoller();
          startAgentRuntime();
          return;
        }
      } catch { /* 探测异常不影响主隧道 */ }
      if (!pushProbeStopped) {
        pushProbeTimer = setTimeout(probe, 60000);
        pushProbeTimer.unref?.();
      }
    }
    void probe();
  } catch (e) {
    // 可选增强失败不得冒泡
    console.warn(`[push] 上报器初始化失败（已忽略）：${e && e.message ? e.message : e}`);
  }
}

/**
 * 多 Agent 接入（2026-11-06）：默认**关闭**，只有 `DSH_AGENT_ENABLED=1` 才起。
 *
 * 为什么默认关：这条链路要 spawn 用户的 Claude Code、开本机回环端口、写临时 settings，
 * 且手机端审批还没接通 —— 没有消费方时开机就跑它，是在用户机器上白花钱、白担风险。
 * 启用后若任何一步不满足（没装 CLI / 版本太低 / 已有审批钩子），runtime 会返回明确状态
 * （disabled / cli-missing / version-unsupported / existing-hooks / bridge-error），
 * **绝不静默降级**，也绝不抛错影响远程访问主链路。
 */
let agentRuntime = null;

function startAgentRuntime() {
  if (String(process.env.DSH_AGENT_ENABLED || "") !== "1") return;
  try {
    if (agentRuntime) return;
    const coordinator = ensureApprovalCoordinator();
    agentRuntime = createAgentRuntime({
      // 手机审批：钩子 → 协调器（等手机回执）→ allow/deny；没有协调器时 runtime 内部 fail-closed
      decide: coordinator ? (req) => coordinator.ask(req) : undefined,
      log: (e) => {
        try {
          const level = e && e.level === "error" ? "error" : e && e.level === "warn" ? "warn" : "info";
          console[level]("[agent] " + JSON.stringify(e));
        } catch { /* 忽略 */ }
      }
    });
    // 不 await：失败也只在日志里体现，主链路照常
    void agentRuntime.start().then((r) => {
      try {
        const st = r && r.status ? r.status : "unknown";
        console.log(`[agent] 运行时状态=${st} mode=${(r && r.mode) || "-"}${r && r.reason ? " reason=" + r.reason : ""}`);
        persistBridgeState({ agent: { status: st, mode: (r && r.mode) || null, enabled: true, at: Date.now() } });
      } catch { /* 忽略 */ }
    }).catch((e) => {
      console.warn(`[agent] 启动异常（已忽略）：${e && e.message ? e.message : e}`);
    });
  } catch (e) {
    console.warn(`[agent] 初始化失败（已忽略）：${e && e.message ? e.message : e}`);
  }
}

/**
 * 决策轮询（2026-11-06）：把"手机上点的允许/拒绝"拉回电脑端并写回 DSH。
 *
 * 只有"事件上报已在跑"时才起 —— 没有上报就没有通知，也就不可能有回执；
 * 所有异常吞掉只记日志，绝不阻塞隧道。
 */
/**
 * 审批协调器（2026-11-06）：把 Claude Code 的审批请求接到手机回执上。
 * 只有"推送上报已在跑"时才创建 —— 没有手机通道，等 90 秒再拒绝毫无意义。
 */
let approvalCoordinator = null;

function ensureApprovalCoordinator() {
  if (approvalCoordinator) return approvalCoordinator;
  try {
    approvalCoordinator = createApprovalCoordinator({
      report: (info) => pushReporter && pushReporter.reportApproval ? pushReporter.reportApproval(info) : false,
      log: (level, message) => {
        try {
          if (level === "warn") console.warn(message);
          else console.log(message);
        } catch { /* 忽略 */ }
      }
    });
  } catch (e) {
    console.warn(`[approval] 协调器初始化失败（已忽略）：${e && e.message ? e.message : e}`);
    approvalCoordinator = null;
  }
  return approvalCoordinator;
}

let decisionPoller = null;

/**
 * 把「人做的审批决定」落到电脑端（**手机拍板与企微卡片共用同一条路**）。
 *
 * 顺序与 decision-poller 原来的 apply 完全一致，抽出来只为让企微卡片复用：
 *   ① 先看是不是"本地 Agent（Claude Code）"的审批 —— 协调器认得就消费掉；
 *   ② 否则按 DSH 审批回执处理：allow 只映射成 `allowed-once`，**绝不升级成永久放行**。
 *
 * @param {string} requestId DSH 的审批事件 id
 * @param {"allow"|"deny"} decision
 * @returns {Promise<{ok:boolean, via?:string, reason?:string}>} 永不抛
 */
async function applyApprovalDecision(requestId, decision) {
  const id = String(requestId || "");
  if (!id) return { ok: false, reason: "缺少审批请求 id" };
  const decided = decision === "allow" ? "allow" : "deny";
  try {
    if (approvalCoordinator && approvalCoordinator.resolve(id, decided)) return { ok: true, via: "coordinator" };
  } catch { /* 继续走 DSH 那条路 */ }
  try {
    if (!pushReporter || typeof pushReporter.answerApproval !== "function") {
      return { ok: false, reason: "审批回执通道未就绪（事件订阅还没连上）" };
    }
    await pushReporter.answerApproval(id, decided === "allow" ? "allowed-once" : "rejected");
    return { ok: true, via: "dsh" };
  } catch (e) {
    return { ok: false, reason: redactText(e) };
  }
}

function startDecisionPoller() {
  try {
    if (decisionPoller) return;
    decisionPoller = createDecisionPoller({
      apiBase: API_BASE,
      deviceId: DEVICE_ID,
      tokenProvider: pushSession.tokenProvider,
      fetchImpl: pushSession.fetchImpl,
      apply: async (item) => {
        // 手机拍板与企微卡片走同一条路（见 applyApprovalDecision 的说明）。
        // 失败必须 throw：decision-poller 据此计入 failed 并写日志（沿用改动前的语义）。
        const r = await applyApprovalDecision(item.request_id, item.decision);
        if (!r || r.ok !== true) throw new Error((r && r.reason) || "审批回执未能送达电脑端");
        return r;
      },
      log: (level, message) => {
        try {
          if (level === "warn") console.warn(message);
          else console.log(message);
        } catch { /* 忽略 */ }
      }
    });
    decisionPoller.start();
  } catch (e) {
    console.warn(`[decision] 轮询器初始化失败（已忽略）：${e && e.message ? e.message : e}`);
  }
}

function startWeChat() {
  if (WECHAT_DISABLED) {
    console.log("[bridge] 微信通道已禁用(DSH_WECHAT=0)");
    return;
  }
  try {
    const relayDir = path.dirname(CONFIG_PATH);
    const cfg = loadLocalConfig();
    wechatRuntime = createWeChatRuntime({
      relayDir,
      // 传**取值器**而不是当次的值（0.7.0-beta.2 修复）。
      //
      // 【2026-10-09 真机故障】这里以前传的是 `UPSTREAM` 这个**当次快照**：bridge 起来时宿主还在
      //   3080，随后宿主换了端口（Desktop 每次启动随机），隧道转发侧因为每次读最新 UPSTREAM 而
      //   一切正常，**唯独微信事件通道抱着 3080 死循环重连** —— 现象极具迷惑性：手机能开页面、
      //   bridge-status 显示 online，但任务跑完**一条推送都没有**，日志里只有刷屏的
      //   `connect ECONNREFUSED 127.0.0.1:3080`。
      // 现在取值器每次重连都会重新求值，并在打到死端口时主动触发一次上游重发现。
      upstream: () => currentUpstreamForChannel(),
      cookieOf: harnessCookieOf,
      secret: process.env.DSH_BRIDGE_SECRET || (typeof cfg.bridge_secret === "string" ? cfg.bridge_secret : ""),
      // 免费/付费分层:档位来自账号的生效套餐,App 链接是免费用户越界时的转化入口。
      tierProvider: resolveWechatTier,
      // 到期提醒的数据来源(复用上面那次 /api/me,不额外打网络)
      accountInfo: wechatAccountInfo,
      appUrl: wechatAppUrl(),
      // 模块自己的消息已带 `[wechat]` / `[wechat/events]` 前缀,这里**不能再加一次**
      // (真机日志里出现过 `[wechat] [wechat] 控制面已就绪`)。没前缀的兜底补一个。
      logger: {
        info: (m) => console.log(tagWeChat(m)),
        warn: (m) => console.warn(tagWeChat(m)),
        error: (m) => console.warn(tagWeChat(m)),
        debug: () => {},
        // WeChatChannel 构造时会给 token 登记脱敏;这里保持同样契约(日志不落 token)
        addSecret: () => {}
      }
    });
    wechatRuntime.start().catch((e) => {
      console.warn(`[bridge] 微信通道启动失败(不影响远程访问): ${redactText(e)}`);
    });
  } catch (e) {
    console.warn(`[bridge] 微信通道初始化失败(不影响远程访问): ${redactText(e)}`);
    wechatRuntime = null;
  }
}

/** 优雅退出微信通道(notifystop + 关控制面)。失败只记日志。 */
async function stopWeChat() {
  const rt = wechatRuntime;
  wechatRuntime = null;
  if (!rt) return;
  try {
    await rt.stop();
  } catch (e) {
    console.warn(`[bridge] 微信通道停止失败(忽略): ${redactText(e)}`);
  }
}

/* ── 企业微信「智能机器人」长连接（task-21）──────────────────────────────────────
 *
 * 为什么默认关闭：这是**可选增强**，多一条常驻 WebSocket + 明文 secret 文件；
 * 没有配置的用户不应该为此付任何代价（零连接、零文件、零日志噪音）。
 *
 * 启动条件（全部满足才起）：<relayDir>/im-bots.json 存在 && wecom.enabled === true
 * && botId 与 secret 都非空。开关：
 *   · DSH_IM_BOTS=0        —— 整个功能强制关闭（连配置都不看）
 *   · DSH_IM_BOT_NOTIFY=0  —— 只关出站通知（入站转发照常）
 *   · DSH_PUSH_REPORT=0    —— 既有推送总闸，同样关掉本通知（口径一致）
 *
 * 配置热更新由 controller 自己 fs.watchFile(2s) 完成（改凭据/停用都不需要重启 bridge）；
 * 任何异常都只记日志 —— 绝不影响远程访问主链路。
 */
let imBots = null;          // 企业微信控制器
let imBotsDingtalk = null;  // 钉钉控制器（两路独立：任一失败不影响另一个）
let imBotsFeishu = null;    // 飞书控制器（同理；SDK 未下载时只写 sdk_missing 状态）

/** IM 机器人日志（两路共用同一前缀规则）。 */
function imBotLog(level, message) {
  try {
    if (level === "warn" || level === "error") console.warn(message);
    else console.log(message);
  } catch { /* 忽略 */ }
}

function startImBots() {
  // ⓪ 钉钉扫码授权断点续轮询（fire-and-forget，绝不阻塞隧道/连接主链路）：
  //    上次没等到用户确认就重启/关面板也没关系 —— 会话在磁盘上，桥一跑就继续 poll，
  //    成功后自动写 im-bots.json（credentialSource:"scan"）→ controller 热更新把机器人连上。
  try {
    void resumeDingtalkAuth({
      relayDir: RELAY_DIR,
      logger: imBotLog,
      onWarn: (m) => imBotLog("warn", m),
      onSuccess: () => { try { startImBots(); } catch { /* 忽略 */ } }
    }).catch((e) => {
      console.warn(`[bridge] 钉钉扫码授权续轮询失败(不影响远程访问): ${redactText(e)}`);
    });
    // 控制命令文件：插件写 <relayDir>/im-dingtalk-auth-cmd.json（begin/cancel），桥读并执行。
    // 插件不需要 device_code，也不需要 HTTP 端点 —— 只表达意图；桥在跑就能接住。
    startDingtalkAuthCommandWatcher({
      relayDir: RELAY_DIR,
      logger: imBotLog,
      onWarn: (m) => imBotLog("warn", m),
      onSuccess: () => { try { startImBots(); } catch { /* 忽略 */ } }
    });
  } catch (e) {
    console.warn(`[bridge] 钉钉扫码授权续轮询初始化失败(忽略): ${redactText(e)}`);
  }
  // ① 企业微信（现有）
  try {
    if (!imBots) {
      imBots = createWecomBotController({
        relayDir: RELAY_DIR,
        // 订阅器要连的本机 dsh web：传取值器，宿主换端口时下一次重连能跟上
        botOptions: {
          upstream: () => currentUpstreamForChannel(),
          cookie: harnessCookieOf,
          // 会员判定（2026-11-07 业主拍板：通知免费 / 审批免费 / 互动半阉割）：
          // 直接复用微信通道那份档位解析（/api/me → 服务端权益包，含 caps/limits/rev），
          // 拿不到就由 wecom-bot 按 free fail-closed 处理。
          capsProvider: resolveWechatTier,
          // 免费用户越界时的转化入口（与微信通道同一个 App 地址；wecom-bot 拼 /app/promo）
          appUrl: wechatAppUrl()
        },
        // 企微审批卡片点按钮 → 与手机拍板同一条路（协调器 → DSH 回执）；失败返回 {ok:false} 让卡片显示"没送达"
        onApprovalDecision: (requestId, decision) => applyApprovalDecision(requestId, decision),
        log: imBotLog
      });
      // 不 await：配置读取/连接都是可选增强，失败绝不影响隧道
      void imBots.start().catch((e) => {
        console.warn(`[bridge] 企业微信机器人通道启动失败(不影响远程访问): ${redactText(e)}`);
      });
    }
  } catch (e) {
    console.warn(`[bridge] 企业微信机器人通道初始化失败(不影响远程访问): ${redactText(e)}`);
    imBots = null;
  }
  // ② 钉钉 Stream（2026-11-08）：默认关闭；与企微共用 im-bots.json / im-bot-status.json，
  //    配置各自的段（dingtalk）。任一失败不影响企微通道与远程访问主链路。
  try {
    if (!imBotsDingtalk) {
      imBotsDingtalk = createDingtalkBotController({
        relayDir: RELAY_DIR,
        capsProvider: resolveWechatTier,
        appUrl: wechatAppUrl(),
        log: imBotLog,
        botOptions: {
          upstream: () => currentUpstreamForChannel(),
          cookie: harnessCookieOf
        }
      });
      void imBotsDingtalk.start().catch((e) => {
        console.warn(`[bridge] 钉钉机器人通道启动失败(不影响远程访问): ${redactText(e)}`);
      });
    }
  } catch (e) {
    console.warn(`[bridge] 钉钉机器人通道初始化失败(不影响远程访问): ${redactText(e)}`);
    imBotsDingtalk = null;
  }
  // ③ 飞书（2026-11-08）：默认关闭；官方 SDK 按需下载（不随包分发），未下载时控制器只写
  //    status=sdk_missing（面板据此显示「下载依赖」），不建连、不崩、不影响其它通道。
  try {
    if (!imBotsFeishu) {
      imBotsFeishu = createFeishuBotController({
        relayDir: RELAY_DIR,
        capsProvider: resolveWechatTier,
        appUrl: wechatAppUrl(),
        log: imBotLog,
        // 飞书卡片点按钮 → 与企微/手机拍板同一条路（协调器 → DSH 回执）
        onApprovalDecision: (requestId, decision) => applyApprovalDecision(requestId, decision),
        botOptions: {
          upstream: () => currentUpstreamForChannel(),
          cookie: harnessCookieOf
        }
      });
      void imBotsFeishu.start().catch((e) => {
        console.warn(`[bridge] 飞书机器人通道启动失败(不影响远程访问): ${redactText(e)}`);
      });
    }
  } catch (e) {
    console.warn(`[bridge] 飞书机器人通道初始化失败(不影响远程访问): ${redactText(e)}`);
    imBotsFeishu = null;
  }
}

/** 优雅退出 IM 机器人通道（企微 + 钉钉，互不影响）。失败只记日志。 */
async function stopImBots() {
  // 先停扫码授权轮询/命令监听（**保留** auth 文件：下次启动能续轮询；用户显式取消才删文件）
  try { stopDingtalkAuthCommandWatcher(); } catch { /* 忽略 */ }
  try { stopDingtalkAuthPolling(); } catch { /* 忽略 */ }
  const wecom = imBots;
  const dingtalk = imBotsDingtalk;
  const feishu = imBotsFeishu;
  imBots = null;
  imBotsDingtalk = null;
  imBotsFeishu = null;
  if (wecom) {
    try { await wecom.stop(); } catch (e) {
      console.warn(`[bridge] 企业微信机器人通道停止失败(忽略): ${redactText(e)}`);
    }
  }
  if (dingtalk) {
    try { await dingtalk.stop(); } catch (e) {
      console.warn(`[bridge] 钉钉机器人通道停止失败(忽略): ${redactText(e)}`);
    }
  }
  if (feishu) {
    try { await feishu.stop(); } catch (e) {
      console.warn(`[bridge] 飞书机器人通道停止失败(忽略): ${redactText(e)}`);
    }
  }
}

function redactText(e) {
  return String(e && e.message ? e.message : e).slice(0, 200);
}

/* ── C2：同机单实例保护（lock 文件 + PID/命令行校验，失败安全）────────────────────
 *
 * 为什么需要（诊断报告 04 §4.4）：同机两个 bridge 用同一个 deviceId 连中继会**互相顶号**
 *（router close(4000)），周期 2~3.5s 的乒乓。来源有孤儿进程（watcher 被 TerminateProcess
 * 收掉、bridge 漏成孤儿）、升级后旧进程未退、插件自愈与任务计划同时拉。watcher 层的 pid 文件
 * 管不住这几种，所以 bridge 自己再上一把"本配置目录内只允许一个实例"的锁。
 *
 * 判定纪律（误杀/误挡的代价不对称）：
 *   · pid 死了 / pid 被系统回收给**无关进程** → 抢锁（陈旧锁绝不能把 bridge 永久挡在门外）；
 *   · pid 活着且命令行确认是 `dsh-bridge.mjs` → 判定"已有实例"，本实例退出（退出码 4，
 *     watcher 会暂停 5 分钟，见 dsh-setup.mjs）；
 *   · 取不到命令行（ps/PowerShell 不可用）→ **放行**（fail-safe 方向）：宁可冒着多开的风险也
 *     不能让"锁检查失败"变成"bridge 永远起不来"，多开由上面的 4000 长退避/退出兜底。
 */
const INSTANCE_LOCK_FILE = ".dsh-bridge-instance.lock";
/**
 * 是否启用单实例锁：生产形态（配置目录运行时 / npm 安装）恒启用；
 * 仓库里直接 `node clients/dsh-remote/dsh-bridge.mjs` 调试时不落锁，避免把锁文件写进工作区。
 */
const INSTANCE_GUARD_ENABLED = Boolean(process.env.DSH_BRIDGE_CONFIG) || ROOT.includes(`${path.sep}node_modules${path.sep}`);

/** 该 pid 的完整命令行（取不到返回空串 —— 调用方据此走 fail-safe）。 */
function commandLineOfPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  if (process.platform === "win32") {
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      return String(spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { encoding: "utf8", timeout: 8000, windowsHide: true }).stdout || "").trim();
    } catch { return ""; }
  }
  try {
    return String(execSync(`ps -p ${pid} -o command=`, { encoding: "utf8", timeout: 3000, windowsHide: true }) || "").trim();
  } catch { return ""; }
}

function isOurBridgeCommand(cmd) {
  const c = String(cmd || "");
  return /dsh-bridge\.mjs/.test(c) && /clients[\\/]dsh-remote/.test(c);
}

/**
 * 锁归属判定（纯函数，便于单测）：steal=可以抢锁；blocked=已有真实例；unknown=看不住但别阻塞。
 * @returns {"steal"|"blocked"|"unknown"}
 */
export function instanceLockVerdict({ selfPid = 0, pid = 0, alive = false, isOurBridge = false, commandKnown = true } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return "steal";
  if (pid === selfPid) return "steal";
  if (!alive) return "steal";
  if (isOurBridge) return "blocked";
  if (!commandKnown) return "unknown";
  return "steal"; // pid 被系统回收给了无关进程
}

/** 抢单实例锁。返回 { ok, pid?, degraded? }；ok=false 表示确实有另一个实例。 */
function acquireInstanceLock() {
  if (!INSTANCE_GUARD_ENABLED) return { ok: true, skipped: true };
  const file = path.join(RELAY_DIR, INSTANCE_LOCK_FILE);
  const payload = JSON.stringify({ pid: process.pid, at: Date.now(), script: "dsh-bridge.mjs" });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(RELAY_DIR, { recursive: true });
      const fd = fs.openSync(file, "wx"); // 排他创建：要么拿到，要么 EEXIST
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      return { ok: true };
    } catch (e) {
      if (e && e.code !== "EEXIST") return { ok: true, degraded: true }; // 写不了锁 → 失败安全：照常启动
      let info = null;
      try { info = JSON.parse(fs.readFileSync(file, "utf8")); } catch { info = null; }
      const pid = Number(info && info.pid);
      const alive = Number.isInteger(pid) && pid > 0 ? isPidAlive(pid) : false;
      const cmd = alive ? commandLineOfPid(pid) : "";
      const verdict = instanceLockVerdict({
        selfPid: process.pid, pid, alive,
        isOurBridge: isOurBridgeCommand(cmd),
        commandKnown: Boolean(cmd)
      });
      if (verdict === "blocked") return { ok: false, pid };
      if (verdict === "unknown") {
        // 看不住：不删别人的锁，也不阻塞自己（多开由 4000 处理兜底）。
        return { ok: true, degraded: true, pid };
      }
      try { fs.rmSync(file, { force: true }); } catch { /* 抢不到就算了，下一轮 */ }
    }
  }
  return { ok: true, degraded: true };
}

/** 释放自己那把锁（只删 owner === 本进程 的锁，绝不删别人的）。 */
function releaseInstanceLock() {
  if (!INSTANCE_GUARD_ENABLED) return;
  const file = path.join(RELAY_DIR, INSTANCE_LOCK_FILE);
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number(info && info.pid) === process.pid) fs.rmSync(file, { force: true });
  } catch { /* 没锁/已被抢 → 忽略 */ }
}

/** 本进程 pid 是否活着（不影响别的进程；EPERM 视为活着）。 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

async function runTunnel() {
  // 先动态确定上游再连隧道：上游端口不是 3080 时（DSH Desktop 默认 43120）这一步是关键 ——
  // 否则 bridge 会连上中继、手机也能打开页面，但每个请求都打到一个没人听的端口。
  await refreshUpstream("启动");
  console.log(`[bridge] 上游地址已确定: ${UPSTREAM}`);
  const token = await resolveToken();
  if (!token) {
    console.error("[bridge] 隧道模式需要账号认证:请设 DSH_BRIDGE_TOKEN,或 DSH_BRIDGE_PHONE+DSH_BRIDGE_PASSWORD");
    process.exit(1);
  }
  // 把刚拿到的 JWT 喂给档位查询的缓存:否则 startWeChat 里的档位校准会**再登录一次**
  // (真机日志实测:同一个桥接启动里出现两条并发的 device-login)。
  // 而 /api/device-login 是按出口 IP 限流的 —— 每次启动都多花一份登录额度没有道理。
  WECHAT_TIER_TOKEN = { value: token, at: Date.now() };
  // 新进程开始:重置状态文件(上一轮的成功记录不能代表这一轮,面板据此判定 online)。
  // `pid` 一并写入 = **bridge 自证身份**:插件可以用「state.pid 活着 + heartbeat_at 新鲜」
  // 判断桥是否真的在跑,不必依赖按镜像名(node.exe)扫描 —— 桌面端宿主拉起的进程名不是 node.exe。
  persistBridgeState({ pid: process.pid, heartbeat_at: Date.now(), device_id: DEVICE_ID, started_at: Date.now(), phase: "connecting", last_error: null }, { reset: true });
  await initE2ee(token);
  const reg = await registerDeviceInAccount(token);
  if (reg && reg.status === "locked") {
    // 旧版服务端 409 device_limit_exceeded（新契约走 router 的 device_locked，见 connectTunnel）：
    // 不再 process.exit(1) 空转，改为 30s 轮询等待解锁/解绑（契约 §6.2，向后兼容）
    enterLockedWait(token, reg.locked);
  } else {
    connectTunnel(token);
  }
  // 隧道已发起（或已进入锁定等待）后再起微信:主链路优先,微信永不阻塞远程访问
  startWeChat();
  // 同理：推送上报也是可选增强，最后起、失败静默
  startPushReporter(token);
  // 企业微信「智能机器人」长连接（默认关闭；没有 im-bots.json 就是 no-op）
  startImBots();
  // 多 Agent 运行时：默认关，只有 DSH_AGENT_ENABLED=1 **且** 推送通道已就绪时才起
  //（没有手机通道 = 审批无处可问，起了只会卡住用户）
  setTimeout(() => {
    console.log(`[bridge] 隧道模式运行中(上游 ${UPSTREAM},Ctrl-C 退出)`);
  }, 1000);
}

/**
 * 给 stdout/stderr 的每一行加 ISO 时间戳。
 *
 * 【2026-09-25 故障】bridge 日志**没有任何时间戳**，于是排查
 * 「任务跑完没收到微信推送」时完全无法把日志和事件对上时间：
 * 不知道最后一条 `sendmessage 失败` 发生在用户的回话之前还是之后，
 * 最后只能靠"数行数 ÷ 每分钟行数"去估时间（估出来的结论还差点搞反方向）。
 * 加了时间戳之后，这类问题一眼可读。只影响本进程的输出（日志由 watcher 重定向到 .dsh-bridge.log）。
 */
function stampConsoleLines() {
  for (const level of ["log", "info", "warn", "error"]) {
    const original = console[level]?.bind(console);
    if (typeof original !== "function") continue;
    console[level] = (...args) => {
      try {
        original(`[${new Date().toISOString()}]`, ...args);
      } catch {
        original(...args);
      }
    };
  }
}

async function main() {
  stampConsoleLines();
  // 隧道模式是唯一模式(WebRTC/信令已废弃删除)
  if (!TUNNEL_URL) {
    console.error("[bridge] 缺少 DSH_BRIDGE_TUNNEL_URL:隧道模式是唯一模式(请设 relay-router 地址)");
    process.exit(1);
  }
  // ⚠️ 本文件此前**一个 process.on 都没有** —— 被 launchd/systemd/schtasks 杀掉时,
  // 微信长轮询不会收到信号,腾讯侧会一直以为通道在线(notifystop 永远不发)。
  // 只注册在 main() 里(被测试 import 时不污染测试进程)。
  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[bridge] 收到 ${sig},正在优雅退出...`);
    // 退出前把 E2EE 会话库刷一次（滑动 TTL 的 usedAt 要落盘；崩溃也能恢复到最多 60s 前）
    try { e2ee.flushStore(); } catch { /* 已内部兜底 */ }
    // 退出前尽力把待上报的事件发出去（最多等 1s，绝不阻塞退出）
    try { if (decisionPoller) decisionPoller.stop(); } catch { /* 已内部兜底 */ }
    // 未决审批一律拒绝（绝不留悬挂的 Promise）
    try { if (approvalCoordinator) approvalCoordinator.stop(); } catch { /* 已内部兜底 */ }
    pushProbeStopped = true;
    stopMesh();
    pushSession?.setDisabled(true);
    clearTimeout(pushProbeTimer);
    try { if (pushReporter) await pushReporter.stop(); } catch { /* 已内部兜底 */ }
    // 多 Agent 运行时：关端口、删临时 settings、未决审批一律 deny（runtime 内部保证幂等）
    try { if (agentRuntime) await agentRuntime.stop(); } catch { /* 已内部兜底 */ }
    await stopWeChat();
    // 企业微信机器人长连接：关连接 + 停配置监听（在 process.exit 之前）
    await stopImBots();
    process.exit(0);
  };
  process.on("SIGTERM", () => { shutdown("SIGTERM"); });
  process.on("SIGINT", () => { shutdown("SIGINT"); });
  // Windows 的 TerminateProcess 不会跑上面的信号处理，但 exit 钩子可以（同步操作）——
  // 会话库是同步写，放在这里能在被强杀前尽量落一次盘。
  process.on("exit", () => { try { e2ee.flushStore(); e2ee.disposeStore(); } catch { /* 忽略 */ } });
  // 事件循环延迟探针：心跳自适应要知道"本机是不是忙"（见 adaptiveHeartbeat 长注释）。
  startEventLoopLagMonitor();
  // 【Windows 的关键一条】Windows 上 process.kill() 是**无条件 TerminateProcess**：
  // 上面的 SIGTERM/SIGINT 处理函数在 Windows 上**永远不会被执行**，
  // 于是 notifystop（微信通道下线通知）永远发不出去，腾讯侧一直以为通道还在线。
  // watcher 通过 IPC 发来的 shutdown 消息是 Windows 上唯一能真正跑到的优雅退出路径
  //（POSIX 上也一并走这条，比信号更可靠）。见 src/lifecycle.mjs 的 stopChildGracefully。
  process.on("message", (m) => {
    if (m && m.type === "shutdown") shutdown("IPC shutdown");
  });
  // C2：同机单实例锁（理由/判定纪律见 acquireInstanceLock 上方的长注释）。
  // 放在认证之前：被挡下的第二个实例**不消耗一次 device-login**（登录接口按出口 IP 限流）。
  const lock = acquireInstanceLock();
  if (!lock.ok) {
    console.error(`[bridge] 本机已有另一个 bridge 实例在运行（pid=${lock.pid}，同一配置目录），本实例退出以免两个实例互踢。`);
    console.error("[bridge] 若这来自升级/重装留下的旧实例：结束该进程后重启一次 dsh web 即可。");
    process.exit(DUPLICATE_INSTANCE_EXIT_CODE); // watcher 据此暂停 5 分钟再拉，避免继续顶撞
  }
  if (lock.degraded) {
    console.log("[bridge] 单实例锁检查降级（取不到进程命令行或锁不可写）——照常启动；若出现 code=4000 互踢，本实例会自动让位。");
  }
  process.on("exit", releaseInstanceLock);
  // 桌面端插件「暂存更新」自动安装（应用退出后生效；见 applyPendingPluginUpdate 注释）
  startPendingPluginUpdateWatcher();
  return runTunnel();
}

// ── 桌面端插件「暫存安装」落地（2026-10-24）────────────────────────────────────────────
// dsh-setup 在桌面应用运行时无法直接改写它的 profile（会触发应用退出/重启），改为暂存到
// <relayDir>/pending-plugin/ 并写 marker；bridge 常驻、检测到应用退出后自动原子替换插件目录，
// 用户下次打开应用即加载新版 —— 这样「一键更新」对桌面端也能真正生效（不再需要终端）。
const PENDING_PLUGIN_MARKER = path.join(RELAY_DIR, ".plugin-update-pending.json");
const PENDING_PLUGIN_REQUIRED = ["package.json", "lib/index.js", "lib/client.js", "cordis.patch.yml"];
const PENDING_PLUGIN_DISABLED = process.env.DSH_BRIDGE_PENDING_UPDATE === "0";

/** upstream 端口是否在监听（= DeepSeek Harness 桌面端在运行）。TCP 判断，跨平台。 */
export function probeUpstreamListening({ host = "127.0.0.1", port, timeoutMs = 400 } = {}) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch { /* 忽略 */ } resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}
function upstreamPortOf(url) {
  try { const u = new URL(String(url)); return Number(u.port) || (u.protocol === "https:" ? 443 : 80); } catch { return 0; }
}

/**
 * 应用暂存的插件更新（仅在桌面应用不在运行时）。原子替换：staging → rename，失败保留旧版。
 * @returns {{applied:boolean, reason?:string, version?:string, error?:string}}
 */
export async function applyPendingPluginUpdate({ relayDir = RELAY_DIR, isAppRunning, now = Date.now(), log = console } = {}) {
  const markerPath = path.join(relayDir, ".plugin-update-pending.json");
  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch { return { applied: false, reason: "no_pending" }; }
  const stageDir = String(marker.stageDir || "");
  const profileDir = String(marker.profileDir || "");
  const name = String(marker.pluginDirName || "dsh-remote-web-plugin");
  if (!stageDir || !profileDir || !fs.existsSync(stageDir)) {
    try { fs.rmSync(markerPath, { force: true }); } catch { /* 忽略 */ }
    return { applied: false, reason: "staging_missing" };
  }
  const running = typeof isAppRunning === "function"
    ? await isAppRunning()
    : await probeUpstreamListening({ port: upstreamPortOf(UPSTREAM) });
  if (running) return { applied: false, reason: "app_running" };
  const dest = path.join(profileDir, name);
  const stage = `${dest}.staging-${process.pid}`;
  const backup = `${dest}.backup-${process.pid}`;
  try {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.cpSync(stageDir, stage, { recursive: true });
    for (const rel of PENDING_PLUGIN_REQUIRED) {
      if (!fs.existsSync(path.join(stage, rel))) throw new Error(`暂存包缺少 ${rel}`);
    }
    fs.rmSync(backup, { recursive: true, force: true });
    const had = fs.existsSync(dest);
    if (had) fs.renameSync(dest, backup);
    try {
      fs.renameSync(stage, dest);
    } catch (e) {
      if (had) { try { fs.renameSync(backup, dest); } catch { /* 忽略 */ } }
      throw e;
    }
    if (had) { try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* 忽略 */ } }
    try {
      fs.writeFileSync(
        path.join(relayDir, ".plugin-update-applied.json"),
        JSON.stringify({ version: marker.version, appliedAt: now, profileDir }, null, 2) + "\n"
      );
    } catch { /* 忽略 */ }
    try { fs.rmSync(markerPath, { force: true }); fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    log.info?.(`[bridge] ✅ 插件新版本 ${marker.version} 已自动安装到 ${profileDir}（桌面应用退出后）；重新打开应用即生效`);
    return { applied: true, version: marker.version };
  } catch (e) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* 忽略 */ }
    log.warn?.(`[bridge] 插件暂存安装失败（保留旧版可回退）：${e && e.message ? e.message : e}`);
    return { applied: false, reason: "apply_failed", error: String((e && e.message) || e) };
  }
}

function startPendingPluginUpdateWatcher() {
  if (PENDING_PLUGIN_DISABLED) return null;
  let closedStreak = 0;
  const tick = async () => {
    try {
      if (!fs.existsSync(PENDING_PLUGIN_MARKER)) { closedStreak = 0; return; }
      const running = await probeUpstreamListening({ port: upstreamPortOf(UPSTREAM) });
      if (running) { closedStreak = 0; return; }
      closedStreak += 1;
      if (closedStreak < 2) return; // 连续两次（≈30s）判定不在运行才动手，避开退出/重启瞬间
      await applyPendingPluginUpdate({});
      closedStreak = 0;
    } catch { /* 绝不影响隧道业务 */ }
  };
  const t = setInterval(tick, 15_000);
  t.unref?.();
  void tick();
  return t;
}

// test hooks：镜像页加载看门狗的内部状态（给用例断言"后续请求会撤掉它"，见 test/bridge-html-inject.test.mjs）
export function __mirrorLoadWatchState() { return mirrorLoadWatch ? { ...mirrorLoadWatch } : null; }
export function __armMirrorLoadWatch(path) { armMirrorLoadWatch(path); }
// test hooks：注入 E2EE 服务（生产由 initE2ee 设置；ws-open 会话校验/快速应答用例用）
export function __setE2eeForTest(svc) { e2ee = svc; return e2ee; }
// test hooks：当前 ws 会话数与某条会话的内部状态（快速应答/待发队列用例用）
export function __wsSessionState(id) {
  const s = wsSessions.get(id);
  if (!s) return null;
  return { opened: s.opened === true, pending: s.pending ? s.pending.length : 0, cancelled: s.cancelled === true, failed: s.failed === true };
}

// test hook：E2EE 拒绝计数快照（W1-T3 可观测字段；状态文件里同名 e2ee_ws_reject_* 字段的来源）
export function __e2eeRejectStatsForTest() { return { ...e2eeWsRejectStats }; }

// 直接运行(node dsh-bridge.mjs)时启动服务;被测试 import 时只导出协议函数。
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main();
}

// dsh-remote-web — browser half（手写 bundle，无需构建）
//
// 格式遵循 dsh 浏览器插件约定（双半插件，bundle 手写无构建）：
//   window.__ModuleLoader__.load({ id: <包名>, factory: (require) => {...} })
// factory 内只能 require shell 种子模块（react / react/jsx-runtime 等）。
//
// 功能：
//   - 双入口（2026-09 恢复侧栏注入，与官方共存不遮挡）：
//       ① 官方「设置」→「远程访问」栏目（settings.section，位于「Agent 预设」下方，官方扩展点）；
//       ② 左侧官方「设置」按钮旁注入独立「📱 远程访问」快捷按钮（id=dru-nav-remote，非 clone，
//          插在其前方、同布局不覆盖官方按钮；点击直达该栏目，首次带引导红点）
//          ⚠️ 只认**语义锚点**（`button[aria-haspopup="dialog"]`，且必须在设置弹层之外）：
//             0.2 桌面端的设置面板本身就是 role="dialog" 的弹层，它的栏目也叫「通用设置」，
//             旧代码用「文本包含『设置』」去找锚点 → 按钮被塞进设置面板栏目列表最上面（用户反馈的
//             「植入错了地方」）。现在找不到锚点就**不注入**，绝不将就一个错误的落点。
//   - 栏目内联渲染配置面板（浅色高对比 UI，遵循主流登录体验）
//     · 登录态：已登录显示账号 + 退出登录；未登录显示 登录/注册（在「账号」弹层的分段里）
//     · 🔒 修改密码（账号卡）：已登录账号经 图形验证码+短信验证码 重置（/dsh-remote/password/reset 代理）；
//       成功后全部已授权设备/会话失效 → 本地登出并提示用新密码重新登录（覆盖本机 config 密码）
//     · 忘记密码（登录卡）：未登录时登录表单内「忘记密码？」→ 同一套
//       图形验证码+短信验证码 表单（手机号预填当前输入、可改），成功后本地登出并提示「请用新密码登录」
//     · 登录要求图形验证码；注册要求两次密码 + 图形验证码
//     · 📱 远程访问卡：一次性访问密钥（扫码/直接打开/复制 + 到期倒计时自动刷新）与已授权设备管理
//     · 🤖 微信机器人通道：「通知与消息通道」弹层里的一个平台入口（2026-11-07 IA 重做；
//       顶部 3 tab 已删除，云端/自建降级为「手机访问」弹层内的分段；不再是独立的 settings.section 栏目 ——
//       用户约定：「不要给它单独弄一个菜单，直接放到面板里面」（0.6.11）
//       🔒 登录门（用户约定）：微信通道要求**已注册并登录**，未登录不渲染这个 tab；若会话在
//          tab 开着的时候过期，view 复位回 home（兜底 effect + 分派条件），绝不留空面板。
//       🧭 首屏导览：内容体最上面三行讲清用途（推送 / 回数字拍板 / 微信里交代任务），
//          排在「连接微信机器人」按钮之前 —— 它是绑定的理由，又不把按钮挤出首屏。
//       ✨ 动效引导：未绑定时「连接」按钮做很慢的呼吸（.dru-wx-attn），
//          prefers-reduced-motion:reduce 下关闭；状态从不靠动效单独表达。
//     · bridge 状态与启停开关 + 关于 dsh-remote-web 说明卡片
//     · 🧰 账号卡「更多」：只收纳（用户关掉邀请引导之后的）「升级 / 带新用户」两个入口 ——
//       主界面只剩一个入口，减少营销露出；**档位规格数字（Mbps / GB / 价格）一律不展示**
//       （0.6.11 用户约定：「插件面板里面不要展示『更多』里的 PRO 版本流量带宽」）
//   - 首次安装引导：设置页「远程访问」栏目（官方导航 navCell）旁小红点（localStorage dsh-remote-seen-dot 控制）
//   - shell.overlay：满意度弹窗（安装体验至少 1 小时后弹出，只弹一次）
// 所有数据经同源 /dsh-remote/* 宿主路由读写（node 半提供）。
window.__ModuleLoader__.load({
  id: "dsh-remote-web",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    // ── 微信通道能力**镜像**（面板展示用；判定真身在 clients/dsh-remote/wechat-runtime.mjs）──
    //
    // ⚠️ 这两份必须一致，`wechat-bot-ui.test.mjs` 会逐项比对。
    //    面板多承诺一项，用户绑完去微信一试就会拿到付费提示 —— 只会觉得产品骗人。
    //    用户约定：「免费用户支持什么能力，就有什么能力，不要承诺过多的能力，保持前后一致」。
    //    之所以放在顶层常量而不是内联在 JSX 里：测试要能把它们抠出来跟运行时表对账。
    var WECHAT_FREE_CAPS = ["notify", "approve", "status", "stop", "assign.continue"];
    // 付费侧也用**细粒度**列出:面板要能跟"文案挂在哪个能力上"一一对上,
    // 而运行时那边写粗粒度 "assign" —— 前缀规则下 assign 天然覆盖 assign.new/assign.continue,
    // 所以两边不冲突(有测试按前缀规则核对)。
    var WECHAT_PAID_CAPS = ["notify", "approve", "status", "stop", "assign.new", "assign.continue", "sessions", "summary"];
    var WECHAT_FREE_MSGS_PER_MONTH = 20;
    /** 能力 → 给用户看的一句话（顺序即展示顺序）。 */
    var WECHAT_CAP_LABELS = [
      { cap: "notify", free: "任务完成 / 出错 / 停下 推送到微信", paid: "" },
      { cap: "approve", free: "要你拍板时，回一个数字就完成决定", paid: "" },
      { cap: "assign.continue", free: "继续已有任务（回复即续接）", paid: "" },
      { cap: "assign.new", free: "", paid: "在微信里开新任务" },
      { cap: "sessions", free: "", paid: "列出 / 切换会话" },
      { cap: "summary", free: "", paid: "随时重发重要结论" }
    ];

    var react = require("react");
    var h = react.createElement;
    var useState = react.useState;
    var useEffect = react.useEffect;
    var useCallback = react.useCallback;
    var useSyncExternalStore = react.useSyncExternalStore;

    // ── 样式（浅色高对比，data-plugin 便于 HMR 清理） ───────────────────────
    // 面板主体内嵌于 DSH Web「设置」页的 settings.section 栏目（官方扩展点），
    // 不再使用侧边栏入口与全窗浮动层，故不再需要 .dru-entry/.dru-backdrop/.dru-panel。
    var styleEl = document.createElement("style");
    styleEl.setAttribute("data-plugin", "dsh-remote-web");
    styleEl.textContent = [
      // ═══════════════════════════════════════════════════════════════════════
      // 🎨 主题令牌层（--dru-*）—— 亮色 / 深色双套，**只作用于面板自己的根节点**
      // ───────────────────────────────────────────────────────────────────────
      // 宿主（DeepSeek Harness Web）表达「深色」的实测信号（2026-09 在本机 GUI 实读，见文末说明）：
      //   ① document.body 上的属性 `data-ds-dark-theme` —— **存在即深色**（值恒为空串；
      //      宿主写的是 body.toggleAttribute('data-ds-dark-theme', dark)，不是 data-theme="dark"）
      //   ② document.documentElement.style.colorScheme = 'dark' | 'light' —— **两种模式都会写**，
      //      所以它同时能表达「浅色」，是判断「宿主是否已表态」的可靠依据
      // 出处是宿主自己的实现：@deepseek-ai/dsh-client-ui-theme 的 boot 脚本 +
      // @deepseek-ai/dsh-client-ui-layout 的 ThemePresenter（`html{color-scheme}` + body 调色板属性）。
      //
      // ⚠️ `prefers-color-scheme` **不是**宿主的表达方式：宿主只在用户选「跟随系统」时才看它
      //    （偏好存在 ~/.dsh/settings.yaml 的 ui-theme.preference，本机实测为 "light"）。
      //    所以本插件把它只当**兜底**（宿主没表态时才用系统偏好）。
      //
      // 令牌**只**定义在 .dru-settings-section / .dru-popup / .dru-nav-remote 上，
      // 绝不写 :root / body —— 否则会污染整个 GUI。JS 解析出主题后往根节点写
      // data-dru-theme="dark|light"，下面按属性切换；末一条 `:not([data-dru-theme])`
      // 是 JS 尚未执行时的纯 CSS 兜底（一旦 JS 写过属性就不再参与，不会打架）。
      ".dru-settings-section,.dru-popup,.dru-nav-remote,.dru-standalone-card{",
      "  color-scheme:light;",
      "  --dru-surface:#f6f8fa;",          // 卡片底
      "  --dru-surface-2:#ffffff;",        // 抬升面（输入框/行/弹窗卡）
      "  --dru-surface-3:#eaeef2;",        // 再抬升 / 按下态 / 进度槽
      "  --dru-hover:#f6f8fa;",           // 悬浮底
      "  --dru-fg:#1f2328;",              // 正文
      "  --dru-fg-muted:#57606a;",        // 次级文字
      "  --dru-border:#d0d7de;",          // 面上描边（装饰）
      "  --dru-border-soft:#eaeef2;",     // 更淡的分隔线
      "  --dru-border-ctl:#d0d7de;",      // 控件描边（输入/按钮/页签）
      "  --dru-accent:#0969da;",
      "  --dru-accent-strong:#0860bd;",
      "  --dru-accent-active:#0757a8;",
      "  --dru-accent-fg:#0550ae;",
      "  --dru-accent-tint:#ddf4ff;",
      "  --dru-accent-tint-2:#f0f6ff;",
      "  --dru-accent-tint-border:#b6e3ff;",
      "  --dru-accent-fill:#0969da;",      // 主按钮填充
      "  --dru-on-accent:#ffffff;",        // 主按钮/头像上的文字
      "  --dru-tip-fg:#0a3069;",          // 气泡正文
      "  --dru-tip-fg-strong:#0550ae;",   // 气泡强调
      "  --dru-success:#1a7f37;",
      "  --dru-success-fg:#116329;",
      "  --dru-success-soft:#dafbe1;",
      "  --dru-success-border:#aceebb;",
      "  --dru-success-glow:rgba(26,127,55,.6);",
      "  --dru-warn:#9a6700;",
      "  --dru-warn-fg:#7d4e00;",
      "  --dru-warn-fg-2:#6b5900;",
      "  --dru-warn-soft:#fff8c5;",
      "  --dru-warn-border:#eed888;",
      "  --dru-warn-border-2:#d4a72c;",
      "  --dru-danger:#cf222e;",
      "  --dru-danger-soft:#fff0f1;",
      "  --dru-danger-soft-2:#ffdfe0;",
      "  --dru-danger-border:#ffb3b6;",
      "  --dru-dot-off:#6e7781;",
      "  --dru-reddot:#e5484d;",
      "  --dru-log-bg:#0d1117;",
      "  --dru-log-fg:#e6edf3;",
      "  --dru-overlay:rgba(0,0,0,.5);",
      "  --dru-shadow:rgba(0,0,0,.45);",
      "  --dru-focus:#0969da;",
      "  --dru-focus-halo:rgba(9,105,218,.28);",
      "  --dru-focus-halo-2:rgba(9,105,218,.18);",
      "  --dru-focus-halo-3:rgba(9,105,218,.15);",
      "}",
      // 深色：JS 写的 data-dru-theme 优先；宿主属性作 JS 未执行时的兜底。
      // 取值跟着宿主的深色基色走（body 实测 #151517 / 层 1 #232324 / 层 2 #2c2c2e / 层 3 #353638），
      // 语义色**在深底上重新取值**，不是沿用亮色值（亮色的 #1a7f37 / #cf222e 在深底对比度不足）。
      ".dru-settings-section[data-dru-theme=\"dark\"],.dru-popup[data-dru-theme=\"dark\"],.dru-nav-remote[data-dru-theme=\"dark\"],.dru-standalone-card[data-dru-theme=\"dark\"],",
      "body[data-ds-dark-theme] .dru-settings-section:not([data-dru-theme]),",
      "body[data-ds-dark-theme] .dru-popup:not([data-dru-theme]),",
      "body[data-ds-dark-theme] .dru-nav-remote:not([data-dru-theme]),",
      "body[data-ds-dark-theme] .dru-standalone-card:not([data-dru-theme]){",
      "  color-scheme:dark;",
      "  --dru-surface:#232324;",
      "  --dru-surface-2:#2c2c2e;",
      "  --dru-surface-3:#353638;",
      "  --dru-hover:#303236;",
      "  --dru-fg:#f0f2f5;",
      "  --dru-fg-muted:#b9bec6;",
      "  --dru-border:#52565c;",
      "  --dru-border-soft:#2f3237;",
      "  --dru-border-ctl:#6b7280;",     // 对卡片 3.25:1 —— 控件轮廓在深底上认得出（WCAG 1.4.11）
      "  --dru-accent:#6ba4ff;",
      "  --dru-accent-strong:#8ab8ff;",
      "  --dru-accent-active:#a6c9ff;",
      "  --dru-accent-fg:#9cc4ff;",
      "  --dru-accent-tint:#16324d;",
      "  --dru-accent-tint-2:#1d3c5c;",
      "  --dru-accent-tint-border:#2a5580;",
      "  --dru-accent-fill:#2f6fd0;",
      "  --dru-on-accent:#ffffff;",
      "  --dru-tip-fg:#bcd8ff;",
      "  --dru-tip-fg-strong:#dbe9ff;",
      "  --dru-success:#56d364;",
      "  --dru-success-fg:#7ee787;",
      "  --dru-success-soft:#12351f;",
      "  --dru-success-border:#2b5c39;",
      "  --dru-success-glow:rgba(86,211,100,.45);",
      "  --dru-warn:#e3b341;",
      "  --dru-warn-fg:#f0c674;",
      "  --dru-warn-fg-2:#e8cd94;",
      "  --dru-warn-soft:#3a2d0c;",
      "  --dru-warn-border:#6b5417;",
      "  --dru-warn-border-2:#8a6d1f;",
      "  --dru-danger:#ff7b72;",
      "  --dru-danger-soft:#4a1d1f;",
      "  --dru-danger-soft-2:#5c2426;",
      "  --dru-danger-border:#7a383c;",
      "  --dru-dot-off:#8b9199;",
      "  --dru-reddot:#ff6b6b;",
      "  --dru-log-bg:#0b0d11;",
      "  --dru-log-fg:#e6edf3;",
      "  --dru-overlay:rgba(0,0,0,.66);",
      "  --dru-shadow:rgba(0,0,0,.66);",
      "  --dru-focus:#8ab8ff;",
      "  --dru-focus-halo:rgba(138,184,255,.30);",
      "  --dru-focus-halo-2:rgba(138,184,255,.22);",
      "  --dru-focus-halo-3:rgba(138,184,255,.20);",
      "}",
      // 设置页栏目容器（nav 选中后渲染在 settings.section 内容区）
      ".dru-settings-section{max-width:720px;display:flex;flex-direction:column;gap:14px;padding-top:2px;color:var(--dru-fg)}",
      // 📱 独立「远程访问」弹层（2026-10-25）：入口点击不再去"猜"官方设置面板的 DOM，
      // 直接弹我们自己的一份设置页 —— 宿主改版也影响不到它。
      ".dru-standalone-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dru-overlay)}",
      ".dru-standalone-card{width:min(760px,100%);max-height:88vh;overflow:auto;box-sizing:border-box;padding:18px 20px 22px;border:1px solid var(--dru-border);border-radius:14px;background:var(--dru-surface-2);color:var(--dru-fg);box-shadow:0 18px 60px var(--dru-shadow)}",
      ".dru-standalone-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}",
      ".dru-standalone-title{font-size:16px;font-weight:700}",
      ".dru-standalone-close{appearance:none;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-fg-muted);width:30px;height:30px;border-radius:8px;font-size:18px;line-height:1;cursor:pointer}",
      ".dru-standalone-close:hover{background:var(--dru-hover);color:var(--dru-fg)}",
      "@media (max-width:640px){.dru-standalone-overlay{padding:8px}.dru-standalone-card{max-height:94vh;border-radius:12px;padding:14px 14px 18px}}",
      ".dru-settings-head{display:flex;align-items:center;gap:10px;padding:6px 2px 2px}",
      ".dru-settings-icon{font-size:24px;line-height:1;flex:none}",
      // 标题/副标题优先沿用宿主语义令牌（自带深浅两套），取不到再退回本插件令牌
      ".dru-settings-title{margin:0;font-size:17px;font-weight:600;color:var(--dsw-alias-label-primary,var(--dru-fg))}",
      ".dru-settings-sub{font-size:12.5px;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));margin-top:3px;line-height:1.6}",
      ".dru-settings-body{display:flex;flex-direction:column;gap:14px}",
      // 首次安装引导小红点（挂在设置页「远程访问」导航栏目右上角）
      ".dru-reddot{position:absolute;top:9px;right:12px;width:7px;height:7px;border-radius:50%;background:var(--dru-reddot);box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-2,var(--dru-surface-2));pointer-events:none;z-index:1}",
      ".dru-card{background:var(--dru-surface);border:1px solid var(--dru-border-soft);border-radius:10px;padding:14px 16px;color:var(--dru-fg)}",
      ".dru-card h3{margin:0 0 8px;font-size:13px;font-weight:700;color:var(--dru-fg)}",
      ".dru-url{background:var(--dru-surface-2);border:1px solid var(--dru-border);border-radius:8px;padding:9px 11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;word-break:break-all;display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--dru-fg)}",
      ".dru-url button{flex:none;min-height:44px;padding:10px 14px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-accent);border-radius:6px;font-size:12.5px;font-weight:600;cursor:pointer;font-family:inherit;transition:background .12s ease,border-color .12s ease}",
      ".dru-url button:hover{background:var(--dru-hover);border-color:var(--dru-accent)}",
      ".dru-url button:active{background:var(--dru-surface-3)}",
      ".dru-field{margin-bottom:11px}",
      ".dru-field > label{display:block;font-size:12.5px;font-weight:600;color:var(--dru-fg);margin-bottom:5px}",
      ".dru-input{width:100%;box-sizing:border-box;min-height:44px;padding:10px 11px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-fg);font-size:13.5px;font-family:inherit}",
      ".dru-input:focus{border-color:var(--dru-accent);box-shadow:0 0 0 3px var(--dru-focus-halo)}",
      ".dru-actions{display:flex;gap:8px;flex-wrap:wrap}",
      // 触控目标 ≥44px（相邻 8px，见 .dru-actions/.dru-tabs gap）：按钮统一 min-height + hover/active 反馈
      ".dru-btn{min-height:44px;padding:10px 15px;border-radius:8px;border:1px solid transparent;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;transition:background .12s ease,border-color .12s ease,box-shadow .12s ease}",
      ".dru-btn:disabled{opacity:.55;cursor:default}",
      ".dru-btn-primary{background:var(--dru-accent-fill);color:var(--dru-on-accent);border-color:var(--dru-accent-fill)}",
      ".dru-btn-primary:hover:not(:disabled){background:var(--dru-accent-strong);border-color:var(--dru-accent-strong)}",
      ".dru-btn-primary:active:not(:disabled){background:var(--dru-accent-active);border-color:var(--dru-accent-active)}",
      ".dru-btn-ghost{background:var(--dru-surface-2);color:var(--dru-fg);border-color:var(--dru-border-ctl)}",
      ".dru-btn-ghost:hover:not(:disabled){background:var(--dru-hover);border-color:var(--dru-accent)}",
      ".dru-btn-ghost:active:not(:disabled){background:var(--dru-surface-3)}",
      ".dru-btn-danger{background:var(--dru-surface-2);color:var(--dru-danger);border-color:var(--dru-danger)}",
      ".dru-btn-danger:hover:not(:disabled){background:var(--dru-danger-soft)}",
      ".dru-btn-danger:active:not(:disabled){background:var(--dru-danger-soft-2)}",
      // 行内文字按钮：视觉高度不变（不破坏排版），用 ::after 把命中区扩到 ≥44px
      ".dru-linkbtn{display:inline-block;position:relative;padding:0;border:none;background:none;color:var(--dru-accent);font-size:12.5px;line-height:1.7;cursor:pointer;font-family:inherit;text-decoration:none}",
      ".dru-linkbtn::after{content:\"\";position:absolute;left:-8px;right:-8px;top:-12px;bottom:-12px}",
      ".dru-linkbtn:hover{text-decoration:underline}",
      ".dru-linkbtn:active{color:var(--dru-accent-fg)}",
      ".dru-tabs{display:flex;gap:8px;margin-bottom:12px}",
      ".dru-tab{flex:1;min-height:44px;display:flex;align-items:center;justify-content:center;padding:8px 0;text-align:center;border-radius:8px;cursor:pointer;font-size:13px;font-weight:600;color:var(--dru-fg-muted);background:var(--dru-surface);border:1px solid var(--dru-border-ctl);user-select:none;transition:background .12s ease,border-color .12s ease}",
      ".dru-tab:hover{background:var(--dru-surface-2);border-color:var(--dru-accent);color:var(--dru-accent)}",
      ".dru-tab.active{color:var(--dru-accent);background:var(--dru-surface-2);border-color:var(--dru-accent)}",
      ".dru-captcha{display:flex;align-items:stretch;gap:8px}",
      ".dru-captcha .dru-input{flex:1;min-width:0}",
      ".dru-captcha-box{width:118px;height:44px;flex:none;border-radius:8px;border:1px solid var(--dru-border-ctl);cursor:pointer;background:var(--dru-surface);display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--dru-fg-muted);overflow:hidden}",
      ".dru-captcha-box svg{display:block;width:100%;height:100%}",
      ".dru-user{display:flex;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap}",
      // 退出登录：跟着账号行走（业主 2026-10-17），右侧对齐、次要视觉（不抢主行动）：
      // 触控目标 ≥40px、与账号信息 8px 间距；危险色但不用实底（它不是主行动）。
      ".dru-user-logout{margin-left:auto;flex:none;min-height:40px;padding:8px 12px;border:1px solid var(--dru-border-ctl);border-radius:8px;background:transparent;color:var(--dru-danger);font:500 12.5px/1.2 inherit;font-family:inherit;cursor:pointer;white-space:nowrap}",
      ".dru-user-logout:hover:not(:disabled){background:var(--dru-danger-soft);border-color:var(--dru-danger-border)}",
      ".dru-user-logout:disabled{opacity:.55;cursor:default}",
      ".dru-avatar{width:40px;height:40px;border-radius:50%;background:var(--dru-accent-fill);color:var(--dru-on-accent);display:flex;align-items:center;justify-content:center;font-size:17px;font-weight:700;flex-shrink:0}",
      ".dru-user .mail{font-size:14px;font-weight:600;color:var(--dru-fg);word-break:break-all}",
      ".dru-user .plan{font-size:12px;color:var(--dru-fg-muted);margin-top:2px}",
      ".dru-status-line{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dru-fg)}",
      ".dru-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}",
      ".dru-dot-on{background:var(--dru-success);box-shadow:0 0 6px var(--dru-success-glow)}",
      ".dru-dot-off{background:var(--dru-dot-off)}",
      ".dru-meta{font-size:12px;color:var(--dru-fg-muted);margin-top:6px;word-break:break-all}",
      ".dru-msg{font-size:12.5px;min-height:18px;margin-top:8px}",
      ".dru-msg-ok{color:var(--dru-success)}",
      ".dru-msg-err{color:var(--dru-danger)}",
      ".dru-msg-warn{color:var(--dru-warn)}",
      ".dru-hint{font-size:12px;color:var(--dru-fg-muted);line-height:1.6}",
      // ── 重启 DeepSeek harness（首次安装/更新后置顶提醒 + 底部常驻按钮） ──
      ".dru-restart-alert{display:flex;gap:10px;align-items:flex-start;background:var(--dru-warn-soft);border:1px solid var(--dru-warn-border-2);border-radius:10px;padding:12px 14px;margin-bottom:12px}",
      ".dru-restart-alert-icon{font-size:18px;line-height:1.2}",
      ".dru-restart-alert-title{font-size:13px;font-weight:700;color:var(--dru-warn-fg)}",
      ".dru-restart-alert-sub{font-size:12px;color:var(--dru-warn-fg-2);margin-top:4px;line-height:1.6}",
      ".dru-restart-foot{margin-top:14px;padding-top:12px;border-top:1px solid var(--dru-border-soft);display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
      ".dru-restart-foot .dru-hint{flex:1;min-width:180px;margin:0}",
      // ── 🤖 微信机器人（「📱 远程访问」面板里的第三个 tab：微信机器人通道） ──
      // 主 tab 上的微信绿泡泡（#07c160 = 微信品牌绿）。纯装饰 → 节点上带 aria-hidden，
      // 可访问名字来自同一 tab 里的文字标签（不靠颜色/图标单独表意）。
      // font-variant-emoji:text：让 💬 走文字字形，color 才吃得进去（系统彩色 emoji 忽略 color）；
      // 老浏览器不认这条 CSS → 退化成系统彩色 emoji，图标仍在、可用性不受影响。
      // 内嵌态的内容体只多一个 class 钩子（不再套一层 .dru-settings-section，见 WeChatBotSection）。
      ".dru-wx-ico{flex:none;font-size:15px;line-height:1;color:#07c160;font-variant-emoji:text}",
      ".dru-wx-embed{display:flex;flex-direction:column;gap:14px}",
      // 首屏「这功能是干什么用的」三行导览：未绑定时就摆在最上面（它正是绑定的理由），
      // 但必须**不把「连接」按钮挤出首屏** —— 所以是紧凑小字卡片（12px / 行高 1.5 / 无大内边距），
      // 不是宣传大横幅。所有颜色只引用既有 --dru-* 令牌。
      ".dru-wx-intro{display:flex;flex-direction:column;gap:4px;background:var(--dru-surface-2);border:1px solid var(--dru-border-soft);border-radius:10px;padding:10px 12px;margin:0}",
      ".dru-wx-intro-title{font-size:12.5px;font-weight:700;color:var(--dru-fg)}",
      ".dru-wx-intro-row{font-size:12px;line-height:1.5;color:var(--dru-fg-muted)}",
      // 未绑定时的**动效引导**（用户约定「动效引导」）：主按钮走很慢的呼吸光晕（2.8s/次，
      // 不闪烁、不改布局、不位移），旁边那颗装饰小圆点同步呼吸。
      // 无障碍铁律：① prefers-reduced-motion:reduce 直接关掉动画（见下面媒体查询）；
      // ② 状态**绝不靠动效单独表达** —— 按钮文字「连接微信机器人」与同一卡片里的文字提示
      //    本身就说明了要做什么，动效只是多余的强调；③ 纯装饰小圆点带 aria-hidden。
      ".dru-wx-attn{animation:dru-wx-breathe 2.8s ease-in-out infinite}",
      "@keyframes dru-wx-breathe{0%,100%{box-shadow:0 0 0 0 var(--dru-accent-tint)}50%{box-shadow:0 0 0 6px var(--dru-accent-tint-border)}}",
      ".dru-wx-cta{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;line-height:1.6;color:var(--dru-fg);margin-top:8px}",
      ".dru-wx-attn-dot{flex:none;width:8px;height:8px;margin-top:6px;border-radius:50%;background:var(--dru-accent);animation:dru-wx-pulse 2.8s ease-in-out infinite}",
      "@keyframes dru-wx-pulse{0%,100%{opacity:.35}50%{opacity:1}}",
      // 动效一律可关：系统开了「减弱动态效果」就不再有任何动画（状态仍由文字完整表达）。
      "@media (prefers-reduced-motion: reduce){.dru-wx-attn,.dru-wx-attn-dot{animation:none}}",
      // 二维码是 bridge 下发的 data: URL（qrcode_svg），**不是**外部资源、也不引任何 QR 库；
      // 白底是必须的：微信扫码对深色底上的低对比码识别率差。
      ".dru-wx-qr{display:block;width:200px;height:200px;margin:10px auto 0;background:#fff;border:1px solid var(--dru-border);border-radius:10px;padding:10px;box-sizing:content-box}",
      // 配对码输入行：输入框吃满剩余宽度，提交按钮不换行（窄屏下 input 的 min-width:0 很关键）
      ".dru-wx-code{display:flex;gap:8px;align-items:stretch;margin-top:8px}",
      ".dru-wx-code .dru-input{flex:1;min-width:0;letter-spacing:2px;font-size:16px}",
      ".dru-wx-code .dru-btn{flex:none}",
      // 绑定进行中的阶段行（扫码/等待确认）：小圆点 + 文案，不靠颜色单独表意
      ".dru-wx-phase{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dru-fg);margin-top:10px}",
      // ── 用户反馈模块 ──
      ".dru-fb-tabs{display:flex;gap:8px;margin-bottom:10px}",
      ".dru-fb-tab{flex:1;min-height:44px;display:flex;align-items:center;justify-content:center;padding:8px 0;text-align:center;border-radius:8px;cursor:pointer;font-size:12.5px;font-weight:600;color:var(--dru-fg-muted);background:var(--dru-surface-3);border:1px solid var(--dru-border-ctl);user-select:none}",
      ".dru-fb-tab.active{color:var(--dru-accent);background:var(--dru-surface-2);border-color:var(--dru-accent)}",
      ".dru-fb-select{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-fg);font-size:13.5px;font-family:inherit}",
      ".dru-fb-textarea{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-fg);font-size:13.5px;font-family:inherit;resize:vertical;min-height:64px}",
      ".dru-fb-textarea:focus{border-color:var(--dru-accent);box-shadow:0 0 0 3px var(--dru-focus-halo)}",
      ".dru-fb-select:focus{border-color:var(--dru-accent);box-shadow:0 0 0 3px var(--dru-focus-halo)}",
      ".dru-fb-item{border:1px solid var(--dru-border-soft);border-radius:8px;background:var(--dru-surface-2);padding:10px 12px;margin-bottom:8px;color:var(--dru-fg)}",
      ".dru-fb-item-head{display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap}",
      ".dru-fb-badge{font-size:11px;border-radius:999px;padding:1px 8px;flex:none}",
      ".dru-fb-badge-open{color:var(--dru-warn);background:var(--dru-warn-soft);border:1px solid var(--dru-warn-border)}",
      ".dru-fb-badge-processing{color:var(--dru-tip-fg-strong);background:var(--dru-accent-tint);border:1px solid var(--dru-accent-tint-border)}",
      ".dru-fb-badge-done{color:var(--dru-success-fg);background:var(--dru-success-soft);border:1px solid var(--dru-success-border)}",
      ".dru-fb-cat{font-size:11px;border-radius:999px;padding:1px 8px;flex:none;color:var(--dru-fg-muted);background:var(--dru-surface);border:1px solid var(--dru-border)}",
      ".dru-fb-item-title{font-size:13px;font-weight:600;color:var(--dru-fg);flex:1;min-width:120px}",
      ".dru-fb-item-content{font-size:12.5px;color:var(--dru-fg-muted);white-space:pre-wrap;word-break:break-word;margin:4px 0}",
      ".dru-fb-item-time{font-size:11.5px;color:var(--dru-fg-muted)}",
      ".dru-fb-reply{border-top:1px dashed var(--dru-border-soft);margin-top:8px;padding-top:8px}",
      ".dru-fb-reply-row{display:flex;gap:6px;align-items:flex-start;margin-bottom:6px}",
      ".dru-fb-reply-who{font-size:12px;font-weight:600;color:var(--dru-accent);flex:none;width:76px}",
      ".dru-fb-reply-who.user{color:var(--dru-fg-muted)}",
      ".dru-fb-reply-text{font-size:12.5px;color:var(--dru-fg);white-space:pre-wrap;word-break:break-word;flex:1}",
      ".dru-fb-reply-input{width:100%;box-sizing:border-box;padding:7px 10px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-fg);font-size:12.5px;font-family:inherit;resize:vertical;min-height:44px}",
      ".dru-fb-empty{font-size:12.5px;color:var(--dru-fg-muted);text-align:center;padding:14px 0}",
      // ── 满意度弹窗（1 小时体验后，只弹一次） ──
      ".dru-popup{position:fixed;inset:0;background:var(--dru-overlay);z-index:2147482000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}",
      ".dru-popup-card{width:min(400px,calc(100vw - 48px));background:var(--dru-surface-2);color:var(--dru-fg);border:1px solid var(--dru-border);border-radius:12px;box-shadow:0 24px 64px var(--dru-shadow);font-size:14px;line-height:1.5;font-family:var(--dsw-font-family,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif);overflow:hidden}",
      ".dru-popup-body{padding:22px 22px 16px;text-align:center}",
      ".dru-popup-icon{font-size:34px;margin-bottom:8px}",
      ".dru-popup-title{font-size:16px;font-weight:700;color:var(--dru-fg);margin-bottom:6px}",
      ".dru-popup-sub{font-size:12.5px;color:var(--dru-fg-muted);margin-bottom:16px}",
      ".dru-popup-rate{display:flex;gap:10px;justify-content:center;margin-bottom:14px}",
      ".dru-popup-rate button{flex:1;max-width:96px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface);border-radius:10px;padding:12px 6px;font-size:20px;cursor:pointer;font-family:inherit}",
      ".dru-popup-rate button:hover{border-color:var(--dru-accent);background:var(--dru-accent-tint)}",
      ".dru-popup-rate button.sel{border-color:var(--dru-accent);background:var(--dru-accent-tint);box-shadow:0 0 0 3px var(--dru-focus-halo-3)}",
      ".dru-popup-rate button .lbl{display:block;font-size:11px;color:var(--dru-fg-muted);margin-top:4px;font-weight:600}",
      ".dru-popup-textarea{width:100%;box-sizing:border-box;padding:9px 11px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dru-fg);font-size:13px;font-family:inherit;resize:vertical;min-height:56px;text-align:left}",
      ".dru-popup-invite{background:var(--dru-surface);border:1px dashed var(--dru-border);border-radius:8px;padding:12px;font-size:13px;color:var(--dru-fg-muted);text-align:center;margin-bottom:12px}",
      ".dru-popup-actions{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:14px}",
      ".dru-popup-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 16px;border-top:1px solid var(--dru-border-soft);font-size:12px;color:var(--dru-fg-muted)}",
      ".dru-popup-foot button{min-height:44px;border:none;background:none;color:var(--dru-fg-muted);cursor:pointer;font-size:12.5px;font-family:inherit;padding:10px 8px;border-radius:6px}",
      ".dru-popup-foot button:hover{color:var(--dru-accent);background:var(--dru-hover)}",
      ".dru-popup .dru-msg{text-align:left}",
      ".dru-community-qr{display:block;width:220px;max-width:62vw;margin:0 auto;background:var(--dru-surface-2);padding:10px;border-radius:10px;border:1px solid var(--dru-border);box-sizing:content-box}",
      ".dru-restart-auto{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12.5px;color:var(--dru-success);background:var(--dru-success-soft);border-radius:8px;padding:8px 10px}",
      ".dru-restart-auto.muted{color:var(--dru-fg-muted);background:var(--dru-surface)}",
      ".dru-fb-community{margin-top:16px;padding-top:14px;border-top:1px dashed var(--dru-border);text-align:center}",
      ".dru-fb-community .dru-community-qr{width:180px;max-width:56vw}",
      // ── 自管理：版本与更新（插件面板内提供在线更新/彻底卸载，市场无更新按钮） ──
      ".dru-ver-badge{display:inline-block;font-size:11px;border-radius:999px;padding:1px 8px;margin-left:6px;vertical-align:1px}",
      ".dru-ver-badge-new{color:var(--dru-warn);background:var(--dru-warn-soft);border:1px solid var(--dru-warn-border)}",
      ".dru-ver-badge-ok{color:var(--dru-success-fg);background:var(--dru-success-soft);border:1px solid var(--dru-success-border)}",
      ".dru-up-log{margin-top:8px;background:var(--dru-log-bg);color:var(--dru-log-fg);border-radius:8px;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;max-height:150px;overflow:auto}",
      // 版本卡信息层级（0.6.9）：版本号大字 + 通道 chip + 指标行（已用时/无输出）+ 卡住告警
      ".dru-ver-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dru-ver-num{font-size:15px;font-weight:700;color:var(--dru-fg)}",
      ".dru-ver-chip{font-size:11.5px;border-radius:999px;padding:2px 9px;color:var(--dru-tip-fg);background:var(--dru-accent-tint);border:1px solid var(--dru-accent-tint-border);white-space:nowrap}",
      ".dru-ver-metrics{margin-top:9px;background:var(--dru-surface-2);border:1px solid var(--dru-border);border-radius:8px;padding:9px 11px}",
      ".dru-ver-metric{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12.5px;line-height:1.9;color:var(--dru-fg)}",
      ".dru-ver-metric > span:first-child{color:var(--dru-fg-muted)}",
      ".dru-stall{margin-top:9px;background:var(--dru-warn-soft);border:1px solid var(--dru-warn-border-2);border-radius:8px;padding:10px 12px;font-size:12.5px;line-height:1.65;color:var(--dru-warn-fg-2)}",
      ".dru-stall b{color:var(--dru-warn-fg)}",
      ".dru-spin{width:13px;height:13px;border-radius:50%;border:2px solid var(--dru-border);border-top-color:var(--dru-accent);display:inline-block;vertical-align:-2px;animation:dru-spin .9s linear infinite}",
      "@keyframes dru-spin{to{transform:rotate(360deg)}}",
      // ── 🎁 带新用户换会员（0.6.9）：交换句式奖励大字 → 三步走 → 进度 → 邀请码/链接（一键复制）→ 折叠规则 → 记录 ──
      ".dru-invite-hero{font-size:20px;line-height:1.4;font-weight:700;color:var(--dru-fg);margin:2px 0 8px}",
      ".dru-invite-hero em{font-style:normal;color:var(--dru-accent-fg)}",
      ".dru-invite-sub{font-size:13px;line-height:1.65;color:var(--dru-fg-muted)}",
      ".dru-invite-sub b{color:var(--dru-fg)}",
      ".dru-invite-prog{margin-top:12px;background:var(--dru-surface-2);border:1px solid var(--dru-border);border-radius:8px;padding:10px 12px}",
      ".dru-invite-prog-top{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:600;color:var(--dru-fg)}",
      ".dru-invite-prog-top .n{font-size:15px;font-weight:700;color:var(--dru-accent-fg)}",
      ".dru-invite-bar{height:8px;border-radius:999px;background:var(--dru-surface-3);overflow:hidden;margin:9px 0 7px}",
      ".dru-invite-bar-fill{height:100%;border-radius:999px;background:var(--dru-accent-fill);transition:width .3s ease}",
      ".dru-invite-next{font-size:12.5px;line-height:1.65;color:var(--dru-fg-muted)}",
      ".dru-copy-row{margin-top:12px}",
      ".dru-copy-row:first-child{margin-top:4px}",
      ".dru-copy-label{font-size:12.5px;font-weight:600;color:var(--dru-fg);margin-bottom:6px}",
      ".dru-copy-box{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:var(--dru-surface-2);border:1px solid var(--dru-border);border-radius:8px;padding:9px 11px}",
      ".dru-code-val{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:19px;font-weight:700;letter-spacing:2.5px;color:var(--dru-fg);flex:1;min-width:140px;word-break:break-all}",
      ".dru-link-val{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.55;color:var(--dru-fg);flex:1;min-width:180px;word-break:break-all;overflow-wrap:anywhere}",
      ".dru-copy-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;min-height:44px;padding:10px 16px;border-radius:8px;border:1px solid var(--dru-accent-fill);background:var(--dru-accent-fill);color:var(--dru-on-accent);font:600 13px/1.2 inherit;cursor:pointer;transition:background .12s ease,border-color .12s ease}",
      ".dru-copy-btn:hover:not(:disabled){background:var(--dru-accent-strong);border-color:var(--dru-accent-strong)}",
      ".dru-copy-btn:active:not(:disabled){background:var(--dru-accent-active);border-color:var(--dru-accent-active)}",
      ".dru-copy-btn:disabled{opacity:.55;cursor:default}",
      ".dru-copy-btn.copied{background:var(--dru-success);border-color:var(--dru-success)}",
      ".dru-empty{text-align:center;padding:20px 14px;background:var(--dru-surface-2);border:1px dashed var(--dru-border);border-radius:10px}",
      ".dru-empty-icon{font-size:26px;line-height:1;margin-bottom:8px}",
      ".dru-empty-title{font-size:13.5px;font-weight:600;color:var(--dru-fg);margin-bottom:5px}",
      ".dru-empty-sub{font-size:12.5px;line-height:1.7;color:var(--dru-fg-muted);max-width:380px;margin:0 auto}",
      ".dru-empty-actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:14px}",
      ".dru-disclose{width:100%;box-sizing:border-box;min-height:44px;display:flex;align-items:center;justify-content:space-between;gap:10px;background:var(--dru-surface-2);border:1px solid var(--dru-border-ctl);border-radius:8px;padding:10px 12px;font:600 13px/1.3 inherit;color:var(--dru-fg);cursor:pointer;text-align:left}",
      ".dru-disclose:hover{background:var(--dru-hover);border-color:var(--dru-accent)}",
      ".dru-disclose-caret{font-size:12px;font-weight:600;color:var(--dru-fg-muted);flex:none}",
      // ── 🧰 「更多」收纳体（0.6.10）：账号卡把档位明细与营销入口收在这一层里 ──
      // 折叠时只有一个 .dru-disclose 入口（见账号卡）；展开才出现内容 —— 主界面默认干净。
      // 内容体始终在 DOM 里（收起时用 hidden 隐藏），这样触发按钮的 aria-controls 永远指向真实元素。
      ".dru-more-body{margin-top:8px;background:var(--dru-surface-2);border:1px solid var(--dru-border-soft);border-radius:8px;padding:10px 12px}",
      ".dru-more-head{font-size:12px;font-weight:700;color:var(--dru-fg);margin:0 0 5px}",
      ".dru-more-row{font-size:12.5px;line-height:1.75;color:var(--dru-fg-muted)}",
      ".dru-more-row + .dru-more-row{margin-top:4px}",
      ".dru-more-row b{color:var(--dru-fg)}",
      ".dru-more-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}",
      ".dru-more-actions .dru-btn{flex:1 1 190px}",
      ".dru-rules{margin:10px 0 0;padding-left:20px;font-size:12.5px;line-height:1.8;color:var(--dru-fg-muted)}",
      ".dru-rules li{margin-bottom:6px}",
      ".dru-rules b{color:var(--dru-fg)}",
      ".dru-rec{background:var(--dru-surface-2);border:1px solid var(--dru-border-soft);border-radius:8px;padding:10px 12px;margin-bottom:8px}",
      ".dru-rec-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dru-rec-who{font-size:13px;font-weight:600;color:var(--dru-fg);flex:1;min-width:120px;word-break:break-all}",
      ".dru-rec-when{font-size:12px;color:var(--dru-fg-muted)}",
      ".dru-rec-tag{font-size:11.5px;border-radius:999px;padding:1px 9px;flex:none;white-space:nowrap}",
      ".dru-rec-tag-ok{color:var(--dru-success-fg);background:var(--dru-success-soft);border:1px solid var(--dru-success-border)}",
      ".dru-rec-tag-wait{color:var(--dru-warn);background:var(--dru-warn-soft);border:1px solid var(--dru-warn-border)}",
      ".dru-rec-sub{font-size:12px;color:var(--dru-fg-muted);margin-top:5px;line-height:1.6}",
      ".dru-rec-head{display:flex;gap:8px;font-size:11.5px;font-weight:600;color:var(--dru-fg-muted);padding:0 4px 7px;border-bottom:1px solid var(--dru-border-soft);margin-bottom:9px}",
      // ── 🔀 转化 or 拉新：痛点时刻的并列二选一（两条都是真按钮：命中区 ≥44px、可键盘聚焦） ──
      // 蓝色左边框把它从周边灰字里提出来 —— 用户「正在疼」的时刻不再被一行 12px 灰字糊过去。
      ".dru-dual{margin-top:10px;background:var(--dru-surface-2);border:1px solid var(--dru-border);border-left:3px solid var(--dru-accent);border-radius:8px;padding:11px 12px}",
      ".dru-dual-title{font-size:13px;font-weight:700;color:var(--dru-fg);line-height:1.5}",
      ".dru-dual-sub{font-size:12.5px;line-height:1.65;color:var(--dru-fg-muted);margin-top:3px}",
      // 窄屏（手机）自动上下堆叠；每个按钮都独占一行，绝不缩到点不中
      ".dru-dual-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}",
      ".dru-dual-actions .dru-btn{flex:1 1 210px}",
      ".dru-dual-note{font-size:12px;line-height:1.65;color:var(--dru-fg-muted);margin-top:8px}",
      ".dru-dual-note b{color:var(--dru-fg)}",
      // 三步走（① 复制专属链接 → ② 发给还没注册过的新用户 → ③ 对方上线即到账）
      ".dru-steps{margin:10px 0 0;padding:0;list-style:none;counter-reset:dru-step}",
      ".dru-steps li{position:relative;padding-left:26px;font-size:12.5px;line-height:1.7;color:var(--dru-fg-muted);margin-bottom:7px}",
      ".dru-steps li:last-child{margin-bottom:0}",
      ".dru-steps li::before{counter-increment:dru-step;content:counter(dru-step);position:absolute;left:0;top:2px;width:18px;height:18px;border-radius:50%;background:var(--dru-accent-fill);color:var(--dru-on-accent);font-size:11px;font-weight:700;line-height:18px;text-align:center}",
      ".dru-steps b{color:var(--dru-fg)}",
      // ── 🎁 邀请收益引导气泡（0.6.9）：把「带 N 位新用户 → 得 M 天 PRO」摆到按钮旁 ──
      // 数字来自 public-config 的 invite_rule（见 inviteRuleOf），关闭态/取不到时不渲染。
      // 交互克制：进入时一次 320ms 弹入（power1.out），之后每 4.5s 一次轻微呼吸（占空比 ~28%，不是持续闪烁）。
      ".dru-tip-wrap{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:10px;max-width:100%;min-width:0}",
      ".dru-tip{position:relative;display:flex;align-items:center;gap:9px;flex:1 1 260px;min-width:0;box-sizing:border-box;background:var(--dru-accent-tint);border:1px solid var(--dru-accent-tint-border);border-radius:10px;padding:9px 42px 9px 11px;font-size:12.5px;line-height:1.6;color:var(--dru-tip-fg);animation:dru-tip-in .32s cubic-bezier(.215,.61,.355,1) both}",
      ".dru-tip b{color:var(--dru-tip-fg-strong);font-weight:700}",
      ".dru-tip-ic{flex:none;font-size:16px;line-height:1;display:inline-block;transform-origin:50% 50%;animation:dru-tip-breathe 4.5s ease-in-out 1.2s infinite}",
      ".dru-tip-close{position:absolute;top:4px;right:4px;width:30px;height:30px;display:flex;align-items:center;justify-content:center;padding:0;border:none;background:none;color:var(--dru-tip-fg);font-size:14px;line-height:1;cursor:pointer;border-radius:6px;font-family:inherit}",
      // 视觉 30px，命中区补到 ≥44px（与 .dru-linkbtn 同一手法）
      ".dru-tip-close::after{content:\"\";position:absolute;left:-7px;right:-7px;top:-7px;bottom:-7px}",
      ".dru-tip-close:hover{background:var(--dru-accent-tint-2);color:var(--dru-tip-fg-strong)}",
      "@keyframes dru-tip-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}",
      "@keyframes dru-tip-breathe{0%,72%,100%{transform:scale(1)}82%{transform:scale(1.09)}}",
      // ── 📱 远程访问（一次性访问密钥 + 已授权设备管理） ──
      ".dru-access-flex{display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start;margin-top:10px}",
      ".dru-access-col{flex:1;min-width:230px;display:flex;flex-direction:column;gap:8px}",
      ".dru-qr-img{width:180px;height:180px;flex:none;border-radius:8px;border:1px solid var(--dru-border);background:var(--dru-surface-2);object-fit:contain}",
      ".dru-qr-ph{width:180px;height:180px;flex:none;border-radius:8px;border:1px dashed var(--dru-border);background:var(--dru-surface);color:var(--dru-fg-muted);font-size:12px;display:flex;align-items:center;justify-content:center;text-align:center;padding:10px;box-sizing:border-box}",
      ".dru-url.big{font-size:13.5px;font-weight:600}",
      ".dru-cd{font-size:12px;color:var(--dru-warn);margin-top:2px}",
      ".dru-cd-ok{color:var(--dru-success)}",
      ".dru-key-note{font-size:12px;color:var(--dru-fg-muted);line-height:1.6}",
      ".dru-dev{border:1px solid var(--dru-border-soft);border-radius:8px;background:var(--dru-surface-2);padding:9px 11px;margin-bottom:8px}",
      ".dru-dev-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dru-dev-name{font-size:13px;font-weight:600;color:var(--dru-fg);flex:1;min-width:130px}",
      ".dru-dev-meta{font-size:11.5px;color:var(--dru-fg-muted)}",
      ".dru-dev-sub{font-size:11.5px;color:var(--dru-fg-muted);margin-top:4px}",
      ".dru-dev-tag{font-size:11.5px;color:var(--dru-fg-muted);border:1px solid var(--dru-border);border-radius:999px;padding:0 7px;flex:none;white-space:nowrap}",
      ".dru-dev-tag-off{color:var(--dru-danger);border-color:var(--dru-danger-border);background:var(--dru-danger-soft)}",
      // Phase-5:端到端加密(E2EE)状态行 —— 启用=绿字绿点,未启用=灰字(纯文字状态行,不打扰)
      ".dru-e2ee-line{display:flex;align-items:center;gap:7px;margin-top:6px;font-size:12px;line-height:1.5;color:var(--dru-fg-muted)}",
      ".dru-e2ee-line.ok{color:var(--dru-success)}",
      // ── 📣 公告（0.6.18）──────────────────────────────────────────────────────
      // 侧栏入口上的**未读数字徽标**：与首次引导红点（.dru-nav-remote-dot）同一落点。
      // 两者同时出现会叠在一起，所以 JS 侧是"徽标优先"（有未读就不挂红点，见 RemoteNavEntry）。
      // 数字用白字蓝底（不是红底）：红点=「你还没点过我」，未读数=「有多少条内容」，
      // 语义不同就不该长一样；红色在这个面板里已经被"危险/未读公告本身"占用了。
      ".dru-nav-remote-badge{position:absolute;top:-7px;right:-7px;min-width:16px;height:16px;box-sizing:border-box;padding:0 4px;border-radius:999px;background:var(--dru-accent-fill);color:var(--dru-on-accent);font:700 10.5px/16px inherit;text-align:center;box-shadow:0 0 0 2px var(--dru-surface-2);pointer-events:none}",
      // 状态 chip 行：把原来"各自独占一行"的状态描述收进一行（换行交给 flex-wrap，窄屏不挤）
      ".dru-chiprow{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px}",
      ".dru-chiprow .dru-status-line,.dru-chiprow .dru-e2ee-line{margin-top:0}",
      ".dru-chip{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;line-height:1.5;color:var(--dru-fg);background:var(--dru-surface-2);border:1px solid var(--dru-border-soft);border-radius:999px;padding:3px 10px;max-width:100%}",
      // 二维码右列下方的**提醒区**（引导性内容集中在这里，而不是散落在卡片各处）
      ".dru-access-tips{display:flex;flex-direction:column;gap:6px;margin-top:4px;padding-top:8px;border-top:1px dashed var(--dru-border-soft)}",
      ".dru-access-tips-title{font-size:11.5px;font-weight:700;color:var(--dru-fg-muted);letter-spacing:.5px}",
      ".dru-access-tip-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:1.6;color:var(--dru-fg-muted)}",
      ".dru-access-tip-row b{color:var(--dru-fg)}",
      // ── 📲 激活引导（0.7.10）：把「拿手机做什么」写在远程访问卡最顶部 ──
      // 视觉上刻意用「浅色实底 + 左侧色条」而不是又一条灰 hint：它是**下一步该做的事**，
      // 与状态 chip（描述现状）在层级上必须能一眼分开。
      ".dru-activation-guide{display:flex;flex-direction:column;gap:7px;margin-top:8px;padding:10px 12px;border:1px solid var(--dru-accent);border-left-width:3px;border-radius:8px;background:var(--dru-accent-tint, var(--dru-surface-2))}",
      ".dru-activation-done{border-color:var(--dru-success);background:var(--dru-success-soft, var(--dru-surface-2))}",
      ".dru-activation-title{font-size:13px;font-weight:700;color:var(--dru-fg)}",
      ".dru-activation-step{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;line-height:1.6;color:var(--dru-fg)}",
      ".dru-activation-n{flex:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-top:1px;border-radius:50%;background:var(--dru-accent-fill);color:var(--dru-on-accent);font:700 11px/1 inherit}",
      ".dru-activation-n-ok{background:var(--dru-success, var(--dru-accent-fill))}",
      ".dru-activation-actions{display:flex;flex-wrap:wrap;gap:8px;padding-left:26px}",
      ".dru-activation-alt{font-size:11.5px;line-height:1.6;color:var(--dru-fg-muted);padding-left:26px;word-break:break-all}",
      // ── 🔧 连接失败分档（0.7.10）：红色错误条下面是「原因判断 + 该做什么」 ──
      ".dru-fail-class{margin-top:8px;padding:8px 10px;border:1px solid var(--dru-border-ctl);border-radius:8px;background:var(--dru-surface-2)}",
      ".dru-fail-class-title{font-size:12.5px;font-weight:700;color:var(--dru-fg)}",
      ".dru-fail-class-hint{font-size:12px;line-height:1.6;color:var(--dru-fg-muted);margin-top:3px}",
      // 公告列表（设置面板「📣 公告」卡）
      ".dru-ann-list{display:flex;flex-direction:column;gap:8px}",
      ".dru-ann-item{display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;text-align:left;background:var(--dru-surface-2);border:1px solid var(--dru-border-soft);border-radius:8px;padding:10px 12px;cursor:pointer;font-family:inherit;color:var(--dru-fg)}",
      ".dru-ann-item:hover{border-color:var(--dru-accent);background:var(--dru-hover)}",
      ".dru-ann-item-main{flex:1;min-width:0}",
      ".dru-ann-item-title{font-size:13px;font-weight:600;color:var(--dru-fg);word-break:break-word}",
      ".dru-ann-item-body{font-size:12.5px;line-height:1.6;color:var(--dru-fg-muted);margin-top:3px;white-space:pre-wrap;word-break:break-word}",
      ".dru-ann-item-time{font-size:11.5px;color:var(--dru-fg-muted);flex:none;white-space:nowrap}",
      ".dru-ann-unread{font-size:11px;border-radius:999px;padding:1px 8px;flex:none;color:var(--dru-danger);background:var(--dru-danger-soft);border:1px solid var(--dru-danger-border)}",
      ".dru-ann-pinned{font-size:11px;border-radius:999px;padding:1px 8px;flex:none;color:var(--dru-tip-fg);background:var(--dru-accent-tint);border:1px solid var(--dru-accent-tint-border)}",
      ".dru-ann-img{display:block;width:100%;max-width:420px;margin:10px auto 0;border-radius:8px;border:1px solid var(--dru-border)}",
      // 公告弹窗右上角的 ✕（视觉 28px，命中区用 ::after 补到 ≥44px，与 .dru-tip-close 同一手法）
      ".dru-popup-x{position:absolute;top:6px;right:6px;width:28px;height:28px;display:flex;align-items:center;justify-content:center;padding:0;border:none;background:none;color:var(--dru-fg-muted);font-size:13px;line-height:1;cursor:pointer;border-radius:6px;font-family:inherit}",
      ".dru-popup-x::after{content:\"\";position:absolute;left:-8px;right:-8px;top:-8px;bottom:-8px}",
      ".dru-popup-x:hover{background:var(--dru-hover);color:var(--dru-fg)}",
      // 「更多」的行内变体：账号卡那一颗原来 width:100% 撑满整行，宽而丑；
      // ⚠️ 只用于账号卡（`.dru-disclose-inline`），邀请页的规则披露仍用整行的 .dru-disclose。
      ".dru-disclose-inline{width:auto;min-width:96px;justify-content:center;gap:8px}",
      // 重启强提醒（kind="restart"）：软提示升级为**实底 + 左侧色条**，让人一眼看到"必须动一下"。
      // 保持基类 .dru-restart-alert（用例按这个类名定位），只叠加加强态。
      ".dru-restart-alert-strong{background:var(--dru-warn-soft);border-color:var(--dru-warn-border-2);border-left:4px solid var(--dru-warn-border-2);box-shadow:0 2px 10px var(--dru-shadow)}",
      ".dru-restart-alert-strong .dru-restart-alert-title{font-size:14.5px}",
      // ── 🤖 微信机器人「两步走」操作引导（在 .dru-wx-intro 之上，先讲用途再讲怎么接）──
      ".dru-wx-guide{display:flex;flex-direction:column;gap:6px;background:var(--dru-accent-tint-2);border:1px solid var(--dru-accent-tint-border);border-radius:10px;padding:11px 12px}",
      ".dru-wx-guide-title{font-size:12.5px;font-weight:700;color:var(--dru-tip-fg-strong)}",
      ".dru-wx-guide-step{font-size:12.5px;line-height:1.65;color:var(--dru-fg)}",
      ".dru-wx-guide-step b{color:var(--dru-tip-fg-strong)}",
      ".dru-wx-guide-cmds{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.7;color:var(--dru-fg-muted);background:var(--dru-surface-2);border:1px solid var(--dru-border-soft);border-radius:8px;padding:7px 9px;white-space:pre-wrap;word-break:break-word;margin:0}",
      ".dru-wx-guide-note{font-size:11.5px;line-height:1.6;color:var(--dru-fg-muted)}",
      // 侧栏「远程访问」快捷按钮(2026-09 恢复注入,与官方「设置」按钮共存不遮挡):
      // 独立 button(非 clone),插在官方「设置」按钮之前,同源同布局不覆盖官方热区。
      ".dru-nav-remote{display:inline-flex;align-items:center;gap:6px;height:30px;margin:0 0 2px;padding:0 10px;border:1px solid var(--dru-border-ctl);border-radius:8px;background:var(--dru-surface-2);color:var(--dru-accent);font:500 12.5px/1 inherit;cursor:pointer;white-space:nowrap;user-select:none}",
      ".dru-nav-remote:hover:not(:disabled){background:var(--dru-accent-tint-2);border-color:var(--dru-accent)}",
      // 📱 侧栏底部入口（官方槽位 sidebar.footer.action 内，2026-10-10 三修）：
      // 原生底部项是「整行、无边框、hover 浅底、14px 字」，之前那个自绘胶囊按钮与邻居格格不入。
      ".dru-foot-entry{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;min-height:32px;padding:6px 10px;border:none;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:14px;text-align:left;cursor:pointer;position:relative;white-space:nowrap;user-select:none}",
      ".dru-foot-entry:hover{background:var(--dru-hover)}",
      ".dru-foot-entry:focus-visible{outline:2px solid var(--dru-focus);outline-offset:1px}",
      ".dru-foot-entry .ico{flex:none;width:18px;text-align:center;font-size:15px;line-height:1}",
      ".dru-foot-entry .lbl{overflow:hidden;text-overflow:ellipsis}",
      ".dru-nav-remote-dot{position:absolute;top:-2px;right:-2px;width:8px;height:8px;border-radius:50%;background:var(--dru-reddot);box-shadow:0 0 0 2px var(--dru-surface-2);pointer-events:none}",
      // 侧栏入口与官方按钮同高（30px）；用 ::after 把命中区补到 ≥44px，不破坏与原按钮的对齐
      ".dru-nav-remote::after{content:\"\";position:absolute;left:0;right:0;top:-7px;bottom:-7px}",
      // ── 无障碍基线（0.6.9）────────────────────────────────────────────────
      // 键盘焦点必须可见：放在样式表末尾，覆盖上面任何 outline:none（同特异性后者胜）
      ".dru-settings-section :focus-visible,.dru-popup :focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      ".dru-settings-section [role=\"region\"]:focus-visible{outline-offset:-2px}",
      ".dru-btn:focus-visible,.dru-copy-btn:focus-visible,.dru-tab:focus-visible,.dru-disclose:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px;box-shadow:0 0 0 4px var(--dru-focus-halo-2)}",
      ".dru-tip-close:focus-visible{outline:2px solid var(--dru-focus);outline-offset:1px}",
      ".dru-nav-remote:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      // 尊重系统「减少动态效果」：关掉过渡与旋转动画（状态文字照常更新）。
      // 🎁 引导气泡在这条下**完全不动**（静态显示），符合「reduce 时没有动效」的要求。
      "@media (prefers-reduced-motion: reduce){",
      "  .dru-btn,.dru-copy-btn,.dru-tab,.dru-disclose,.dru-invite-bar-fill,.dru-nav-remote,.dru-input,.dru-fb-tab,.dru-popup-rate button{transition:none !important}",
      "  .dru-spin{animation:none !important;border-top-color:var(--dru-accent)}",
      "  .dru-tip{animation:none !important}",
      "  .dru-tip-ic{animation:none !important}",
      "}",
      // 窄屏（手机竖屏打开本机面板）：卡片内边距收紧、代码/链接不溢出
      "@media (max-width:520px){",
      "  .dru-card{padding:12px 12px}",
      "  .dru-invite-hero{font-size:18px}",
      "  .dru-copy-box{flex-direction:column;align-items:stretch}",
      "  .dru-copy-btn{width:100%}",
      // 气泡独占一行，绝不把按钮挤到屏幕外（320px 下也不横向滚动）
      "  .dru-tip{flex:1 1 100%;padding:9px 40px 9px 10px;font-size:12px}",
      "}",
      // ══════════════════════════════════════════════════════════════════════
      // 🧭 面板信息架构（2026-11-07 业主 UX 重做）：状态头 + 2 列入口网格 + 弹层
      //
      // 为什么重做（业主原话）：「整个交互都是卡片式平铺堆叠，很糟糕。别人产品很清爽，
      // 是弹出式设计，或者是有结构的」「插件端全是文字堆砌，太密集，布局垂直往下垒」。
      // 结构：主面板只留 ①状态头 ②入口网格（每卡 ≤3 行）③一行文字入口；
      //      具体操作全部进弹层（role=dialog，宽 480–560，Esc 关闭，焦点陷阱，关闭回焦点）。
      // 视觉纪律（UX 数据库检索后的落地）：字号 15/600 标题、13/600 卡片标题、13 正文、12 辅助；
      // 行高 1.5；8 网格（卡片内 16）；圆角 12；边框 1px；hover 150ms；尊重 reduced-motion；
      // 图标一律内联 SVG 16px currentColor（**不用 emoji 当图标**）；状态不只靠颜色（圆点+文案）。
      // 颜色全部走宿主主题变量（--dsw-alias-*，缺失时回落本插件的 --dru-*），不硬编码深浅色。
      ".dru-ia{display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.5}",
      ".dru-ia-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,var(--dru-border));background:var(--dsw-alias-bg-layer-2,var(--dru-surface-2))}",
      ".dru-ia-pill{display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap;color:var(--dsw-alias-label-secondary,var(--dru-fg-muted));background:var(--dru-surface-3);border:1px solid var(--dru-border-soft)}",
      ".dru-ia-pill-dot{width:7px;height:7px;border-radius:50%;background:var(--dru-dot-off);flex:none}",
      ".dru-ia-pill.is-on{color:var(--dru-success);border-color:var(--dru-success-border)}",
      ".dru-ia-pill.is-on .dru-ia-pill-dot{background:var(--dru-success);box-shadow:0 0 6px var(--dru-success-glow)}",
      ".dru-ia-pill.is-warn{color:var(--dru-warn-fg)}",
      ".dru-ia-pill.is-warn .dru-ia-pill-dot{background:var(--dru-warn-border-2)}",
      ".dru-ia-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}",
      "@media (max-width:520px){.dru-ia-grid{grid-template-columns:minmax(0,1fr)}}",
      ".dru-ia-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,var(--dru-border));background:var(--dsw-alias-bg-layer-2,var(--dru-surface-2));transition:border-color .15s ease,box-shadow .15s ease}",
      ".dru-ia-card:hover{border-color:var(--dru-accent);box-shadow:0 2px 10px var(--dru-focus-halo-3)}",
      ".dru-ia-card-top{display:flex;align-items:center;gap:8px;min-width:0}",
      ".dru-ia-ico{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border-radius:8px;background:var(--dru-accent-tint);color:var(--dru-accent-fg)}",
      ".dru-ia-card-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,var(--dru-fg));min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dru-ia-card-meta{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));min-height:18px}",
      ".dru-ia-card-actions{margin-top:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dru-ia-links{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;padding:2px 4px}",
      ".dru-ia-link{display:inline-flex;align-items:center;gap:4px;min-height:32px;padding:0;border:0;background:none;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));font:inherit;font-size:12px;cursor:pointer;border-radius:6px}",
      ".dru-ia-link:hover{color:var(--dru-accent)}",
      ".dru-ia-link:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      ".dru-ia-link .dru-reddot{position:static;width:6px;height:6px;box-shadow:none}",
      // ── 弹层（dialog）：宽 480–560、表头/底部操作固定、正文超过 1.5 屏才滚动 ──────
      ".dru-ia-scrim{position:fixed;inset:0;z-index:2147482000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:var(--dru-overlay);animation:dru-ia-fade .15s ease-out}",
      ".dru-ia-dialog{display:flex;flex-direction:column;width:min(520px,calc(100vw - 48px));max-height:min(78vh,640px);box-sizing:border-box;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,var(--dru-border));background:var(--dsw-alias-bg-layer-2,var(--dru-surface-2));color:var(--dsw-alias-label-primary,var(--dru-fg));box-shadow:0 24px 64px var(--dru-shadow);overflow:hidden;font-size:13px;line-height:1.5}",
      ".dru-ia-dialog-head{display:flex;align-items:flex-start;gap:10px;padding:16px;border-bottom:1px solid var(--dru-border-soft);flex:none}",
      ".dru-ia-dialog-title{opacity:1;font-size:15px;font-weight:600;line-height:1.4;min-width:0;flex:1}",
      ".dru-ia-dialog-sub{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));margin-top:2px;font-weight:400}",
      ".dru-ia-dialog-x{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex:none;border-radius:8px;border:1px solid transparent;background:none;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));cursor:pointer}",
      ".dru-ia-dialog-x:hover{background:var(--dru-hover);color:var(--dsw-alias-label-primary,var(--dru-fg))}",
      ".dru-ia-dialog-x:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      ".dru-ia-dialog-body{padding:16px;overflow-y:auto;min-height:0;display:flex;flex-direction:column;gap:12px}",
      ".dru-ia-dialog-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid var(--dru-border-soft);flex:none;background:var(--dsw-alias-bg-layer-2,var(--dru-surface-2))}",
      ".dru-ia-dialog-foot .dru-hint{margin-right:auto}",
      "@keyframes dru-ia-fade{from{opacity:0}to{opacity:1}}",
      // 分段控件（segmented）：把原来顶部的 3 个 tab 降级成弹层内的一段
      ".dru-ia-seg{display:flex;gap:2px;padding:3px;border-radius:10px;background:var(--dru-surface-3);border:1px solid var(--dru-border-soft)}",
      ".dru-ia-seg-btn{flex:1;min-height:32px;padding:0 10px;border:0;border-radius:8px;background:none;color:var(--dsw-alias-label-secondary,var(--dru-fg-muted));font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;transition:background .15s ease,color .15s ease}",
      ".dru-ia-seg-btn:hover{color:var(--dsw-alias-label-primary,var(--dru-fg))}",
      ".dru-ia-seg-btn.is-active{background:var(--dsw-alias-bg-layer-3,var(--dru-surface-2));color:var(--dsw-alias-label-primary,var(--dru-fg));box-shadow:0 1px 2px var(--dru-shadow)}",
      ".dru-ia-seg-btn:focus-visible{outline:2px solid var(--dru-focus);outline-offset:1px}",
      // 平台列表（通道弹层第一步）
      ".dru-ia-list{display:flex;flex-direction:column;gap:8px}",
      ".dru-ia-row{display:flex;align-items:center;gap:12px;width:100%;min-height:52px;padding:10px 12px;box-sizing:border-box;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,var(--dru-border));background:var(--dsw-alias-bg-layer-2,var(--dru-surface-2));color:inherit;font:inherit;text-align:left;cursor:pointer;transition:border-color .15s ease,background .15s ease}",
      ".dru-ia-row:hover{border-color:var(--dru-accent);background:var(--dru-hover)}",
      ".dru-ia-row:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      ".dru-ia-row-main{flex:1;min-width:0}",
      ".dru-ia-row-title{font-size:13px;font-weight:600;line-height:1.4}",
      ".dru-ia-row-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));line-height:1.5}",
      ".dru-ia-row-go{display:inline-flex;align-items:center;gap:4px;flex:none;font-size:12px;color:var(--dru-accent)}",
      // 表单（label 可见、错误就近、按钮 ≥32）
      ".dru-ia-field{display:flex;flex-direction:column;gap:6px}",
      ".dru-ia-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,var(--dru-fg-muted))}",
      ".dru-ia-input{width:100%;min-height:34px;box-sizing:border-box;padding:6px 10px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dsw-alias-bg-layer-1,var(--dru-surface));color:var(--dsw-alias-label-primary,var(--dru-fg));font:inherit;font-size:13px}",
      ".dru-ia-input:focus{outline:2px solid var(--dru-focus);outline-offset:1px;border-color:var(--dru-accent)}",
      ".dru-ia-input[aria-invalid=\"true\"]{border-color:var(--dru-danger)}",
      ".dru-ia-input-row{display:flex;gap:8px}",
      ".dru-ia-input-row .dru-ia-input{flex:1;min-width:0}",
      ".dru-ia-err{font-size:12px;line-height:1.5;color:var(--dru-danger)}",
      ".dru-ia-hint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted))}",
      ".dru-ia-state{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;background:var(--dru-surface-3)}",
      ".dru-ia-state.is-ok{color:var(--dru-success);background:var(--dru-success-soft)}",
      ".dru-ia-state.is-err{color:var(--dru-danger);background:var(--dru-danger-soft)}",
      ".dru-ia-state.is-warn{color:var(--dru-warn-fg);background:var(--dru-warn-soft)}",
      ".dru-ia-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:28px 12px;text-align:center;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted))}",
      ".dru-ia-empty-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,var(--dru-fg))}",
      ".dru-ia-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dsw-alias-label-primary,var(--dru-fg));font:inherit;font-size:13px;font-weight:600;cursor:pointer;transition:background .15s ease,border-color .15s ease}",
      ".dru-ia-btn:hover{border-color:var(--dru-accent);background:var(--dru-hover)}",
      ".dru-ia-btn:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      ".dru-ia-btn[disabled]{opacity:.55;cursor:not-allowed}",
      ".dru-ia-btn.is-primary{border-color:var(--dru-accent-fill);background:var(--dru-accent-fill);color:var(--dru-on-accent)}",
      ".dru-ia-btn.is-primary:hover{background:var(--dru-accent);border-color:var(--dru-accent)}",
      ".dru-ia-btn.is-ghost{border-color:transparent;background:none;color:var(--dru-accent)}",
      ".dru-ia-btn.is-danger{border-color:var(--dru-danger-border);color:var(--dru-danger);background:none}",
      ".dru-ia-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex:none;border-radius:8px;border:1px solid var(--dru-border-ctl);background:var(--dru-surface-2);color:var(--dsw-alias-label-secondary,var(--dru-fg-muted));cursor:pointer}",
      ".dru-ia-iconbtn:hover{color:var(--dru-accent);border-color:var(--dru-accent)}",
      ".dru-ia-iconbtn:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      // 会员档位条 + 「会员功能」徽章（2026-11-07 桥侧会员判定；只做展示，不做门禁）
      ".dru-ia-tier{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;background:var(--dru-surface-3);color:var(--dsw-alias-label-secondary,var(--dru-fg-muted));border:1px solid var(--dru-border-soft)}",
      ".dru-ia-tier.is-member{color:var(--dru-accent-fg);background:var(--dru-accent-tint);border-color:var(--dru-accent-tint-border)}",
      ".dru-ia-tier-name{font-weight:600;min-width:0}",
      ".dru-ia-tier-link{flex:none;font-size:12px;color:var(--dru-accent);text-decoration:none}",
      ".dru-ia-tier-link:hover{text-decoration:underline}",
      ".dru-ia-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.4;color:var(--dru-accent-fg);background:var(--dru-accent-tint);border:1px solid var(--dru-accent-tint-border);cursor:help}",
      "select.dru-ia-input[disabled]{opacity:.6;cursor:not-allowed;background:var(--dru-surface-3)}",
      // 能力行置灰（缺 Robot Code 时不可用，但仍可读 + 有提示）
      ".dru-ia-state.is-disabled{opacity:.6;background:var(--dru-surface-3);cursor:not-allowed}",
      // 飞书 8 步向导：编号列表紧凑可读（一屏内可滚，不撑破弹层）
      ".dru-ia-steps{margin:6px 0 8px;padding-left:20px;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary,var(--dru-fg-muted))}",
      ".dru-ia-steps li{margin:2px 0}",
      // A3/A6（2026-11-07 业主逐条 UI 修正）：状态头右侧按钮组 / 后台服务横向紧凑布局 / 卸载反馈单选行
      ".dru-ia-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}",
      ".dru-bridge-keep{display:flex;align-items:center;gap:6px;margin:8px 0 10px;padding:7px 10px;border-radius:8px;font-size:12px;line-height:1.5;color:var(--dru-warn-fg);background:var(--dru-warn-soft);border:1px solid var(--dru-warn-border)}",
      ".dru-bridge-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 16px;align-items:center}",
      "@media (max-width:520px){.dru-bridge-grid{grid-template-columns:minmax(0,1fr)}}",
      ".dru-bridge-cell{min-width:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted))}",
      ".dru-bridge-cell .dru-status-line{margin:0}",
      ".dru-bridge-cell-action{display:flex;justify-content:flex-end}",
      "@media (max-width:520px){.dru-bridge-cell-action{justify-content:flex-start}}",
      ".dru-actions-wrap{flex-wrap:wrap}",
      ".dru-ia-row-compact{min-height:40px;padding:6px 10px}",
      ".dru-ia-row-compact input[type=radio]{flex:none;margin:0}",
      // 配置页的「为什么要填这些」折叠按钮 + 原生 select 统一外观（业主：别文字堆砌，多余信息收起来）
      ".dru-ia-disclose{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px;padding:0;border:0;background:none;color:var(--dsw-alias-label-tertiary,var(--dru-fg-muted));font:inherit;font-size:12px;cursor:pointer;text-align:left}",
      ".dru-ia-disclose:hover{color:var(--dru-accent)}",
      ".dru-ia-disclose:focus-visible{outline:2px solid var(--dru-focus);outline-offset:2px}",
      "select.dru-ia-input{appearance:none;-webkit-appearance:none;padding-right:28px;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 15px) 50%,calc(100% - 10px) 50%;background-size:5px 5px,5px 5px;background-repeat:no-repeat}",
      "@media (prefers-reduced-motion: reduce){",
      "  .dru-ia-scrim,.dru-ia-card,.dru-ia-btn,.dru-ia-seg-btn,.dru-ia-row{animation:none !important;transition:none !important}",
      "}",
    ].join("\n");
    document.head.appendChild(styleEl);

    // ══════════════════════════════════════════════════════════════════════
    // 🎨 主题跟随（深色 / 亮色）—— 解析宿主信号，实时跟随，不污染宿主
    // ──────────────────────────────────────────────────────────────────────
    /**
     * 宿主表达「深色」的**实测信号**（2026-09 在本机 GUI http://127.0.0.1:3080 用 headless
     * Chromium + CDP 实读，不是猜的）：
     *
     *   ① `document.body` 上的属性 **`data-ds-dark-theme`** —— **存在即深色**，值恒为空串。
     *      宿主写的是 `document.body.toggleAttribute('data-ds-dark-theme', dark)`，
     *      **不是** `data-theme="dark"`、也不是 `class="dark"`。
     *   ② `document.documentElement.style.colorScheme` = `'dark' | 'light'` —— **两种模式都会写**，
     *      所以它同时能表达「浅色」，是判断「宿主是否已经表态」的可靠依据。
     *
     * 实测证据：在真实 GUI 里把 ① 翻成存在、并把 ② 写成 'dark' 之后（这正是宿主 ThemePresenter
     * 的两行原文），`getComputedStyle(document.body).backgroundColor` 由 `rgb(255,255,255)`
     * 变成 `rgb(21,21,23)`，`--dsw-alias-bg-base` 由 `#fff` 变成 `#151517`，
     * `--dsw-alias-label-primary` 由 `#0f1115` 变成 `#f9fafb` —— 整套宿主题跟着切。还原后回到亮色。
     *
     * 出处（宿主自己的代码，非第三方猜测）：
     *   · `@deepseek-ai/dsh-client-ui-theme/lib/index.js` 的 bootThemeScript()：
     *       `document.documentElement.style.colorScheme = dark ? 'dark' : 'light'`
     *       `document.body.toggleAttribute('data-ds-dark-theme', dark)`
     *   · `@deepseek-ai/dsh-client-ui-layout` 的 ThemePresenter（运行期同两处 DOM 写入，
     *     `DARK_ATTRIBUTE = "data-ds-dark-theme"`）
     *
     * ⚠️ `prefers-color-scheme` **不是**宿主的表达方式 —— 宿主只在用户选「跟随系统」时才看它
     *    （偏好存 `~/.dsh/settings.yaml` 的 `ui-theme.preference`，本机实测 `light`；
     *     实测该环境下 `matchMedia('(prefers-color-scheme: dark)').matches === false`，
     *     而用户在 GUI 里切换主题**根本不会**改变它）。所以这里把它**只当兜底**：
     *     宿主没表态（非 DSH 宿主、boot 脚本未执行）时才退回系统偏好。
     */
    var DARK_ATTR = "data-ds-dark-theme";
    var THEME_MQ = "(prefers-color-scheme: dark)";
    /** 读宿主当前主题：'dark' | 'light'。任何异常都退回 'light'（绝不把面板打挂）。 */
    function resolveTheme() {
      try {
        var body = document && document.body;
        if (body && typeof body.hasAttribute === "function" && body.hasAttribute(DARK_ATTR)) return "dark";
        var de = document && document.documentElement;
        var cs = de && de.style ? String(de.style.colorScheme || "").trim().toLowerCase() : "";
        if (cs === "dark") return "dark";
        if (cs === "light") return "light";
        // 宿主没表态 → 系统偏好兜底（`matchMedia` 在 node 测试沙箱里不存在，故双重探测）
        var mq = typeof matchMedia === "function" ? matchMedia(THEME_MQ) : null;
        if (!mq && typeof window !== "undefined" && window && typeof window.matchMedia === "function") mq = window.matchMedia(THEME_MQ);
        if (mq && typeof mq.matches === "boolean") return mq.matches ? "dark" : "light";
      } catch (e) { /* 忽略：判定失败一律按亮色 */ }
      return "light";
    }
    /**
     * 主题外部存储：面板根/弹窗用 useSyncExternalStore 订阅，侧栏按钮用 themeApplyToNav 直改。
     * 用「存储 + 订阅」而不是 useState，是因为侧栏入口挂在面板之外、生命周期也更长。
     */
    var themeState = { value: null, subs: [], obs: null, mq: null, watching: false, navEl: null };
    function themeGet() {
      if (themeState.value === null) themeState.value = resolveTheme();
      return themeState.value;
    }
    function themeApplyToNav() {
      try {
        var el = themeState.navEl || document.getElementById(NAV_ENTRY_ID);
        if (el && el.setAttribute) el.setAttribute("data-dru-theme", themeGet());
      } catch (e) { /* 忽略 */ }
    }
    function themeSubscribe(fn) {
      if (typeof fn !== "function") return function () {};
      themeState.subs.push(fn);
      themeStartWatch();
      return function () {
        var i = themeState.subs.indexOf(fn);
        if (i >= 0) themeState.subs.splice(i, 1); // 组件卸载即退订，不泄漏
      };
    }
    /** 重算主题；变了才通知订阅者（避免无谓重渲染）。 */
    function themeRecompute() {
      var next = resolveTheme();
      if (next === themeState.value) return;
      themeState.value = next;
      themeApplyToNav();
      var subs = themeState.subs.slice();
      for (var i = 0; i < subs.length; i++) { try { subs[i](); } catch (e) { /* 单个订阅者异常不影响其它 */ } }
    }
    /**
     * 开始监听主题变化（幂等）。两个信号源：
     *   · MutationObserver：观察 `<body>` 的属性（data-ds-dark-theme 是属性）+ `<html>` 的
     *     style（color-scheme 写在 html 的内联 style 上）—— 宿主切换时两者都会变；
     *   · matchMedia 的 change 事件：兜底路径（跟随系统）时才会用上。
     * 用户可能在面板开着的时候切主题，所以**必须**实时重算，不能只在加载时判一次。
     */
    function themeStartWatch() {
      if (themeState.watching) return;
      themeState.watching = true;
      try {
        var obs = new MutationObserver(function () { themeRecompute(); });
        if (document.body) obs.observe(document.body, { attributes: true, attributeFilter: [DARK_ATTR, "class", "style"] });
        if (document.documentElement) obs.observe(document.documentElement, { attributes: true, attributeFilter: [DARK_ATTR, "class", "style"] });
        themeState.obs = obs;
      } catch (e) { /* 忽略：没有 MutationObserver 时仍靠 matchMedia 与首帧判定 */ }
      try {
        var mq = typeof matchMedia === "function" ? matchMedia(THEME_MQ) : null;
        if (!mq && typeof window !== "undefined" && window && typeof window.matchMedia === "function") mq = window.matchMedia(THEME_MQ);
        if (mq) {
          if (typeof mq.addEventListener === "function") mq.addEventListener("change", themeRecompute);
          else if (typeof mq.addListener === "function") mq.addListener(themeRecompute);
          themeState.mq = mq;
        }
      } catch (e) { /* 忽略 */ }
      try { if (window && window.addEventListener) window.addEventListener("pagehide", themeStopWatch); } catch (e) {}
      themeRecompute();
    }
    /** 停止监听并释放资源（页面卸载时调用；订阅者仍在时下次 subscribe 会自动重启）。 */
    function themeStopWatch() {
      try { if (themeState.obs) themeState.obs.disconnect(); } catch (e) {}
      themeState.obs = null;
      try {
        if (themeState.mq) {
          if (typeof themeState.mq.removeEventListener === "function") themeState.mq.removeEventListener("change", themeRecompute);
          else if (typeof themeState.mq.removeListener === "function") themeState.mq.removeListener(themeRecompute);
        }
      } catch (e) {}
      themeState.mq = null;
      try { if (window && window.removeEventListener) window.removeEventListener("pagehide", themeStopWatch); } catch (e) {}
      themeState.watching = false;
    }

    // ── 首次安装引导小红点（设置页「远程访问」栏目，localStorage 控制） ────
    // 无 dsh-remote-seen-dot key 视为首次：在设置页导航栏目右上角显示 CSS 圆点；
    // 点击栏目/红点后写入 key（之后不再显示），重启 DSH Web 不复发。
    // 设置页由官方 shell 渲染（class 含 navCell 的导航按钮 + 栏目 label），
    // 注入采用 DOM 兜底：MutationObserver 监听设置页打开，把红点挂到栏目按钮右上角。
    var DOT_SEEN_KEY = "dsh-remote-seen-dot";
    function dotSeen() {
      try { return localStorage.getItem(DOT_SEEN_KEY) === "1"; } catch (e) { return true; }
    }
    function dotMarkSeen() {
      try { localStorage.setItem(DOT_SEEN_KEY, "1"); } catch (e) {}
      try {
        var dot = document.querySelector(".dru-reddot");
        if (dot && dot.parentNode) dot.parentNode.removeChild(dot);
      } catch (e) {}
      if (window.__dshRemoteDotObs) {
        try { window.__dshRemoteDotObs.disconnect(); } catch (e) {}
        window.__dshRemoteDotObs = null;
      }
      window.__dshRemoteDotWatch = false;
    }

    // ── 🎁 邀请收益引导气泡的「已关闭」记忆 ─────────────────────────────────
    // 键名沿用本插件的统一前缀 dsh-remote-（与 dsh-remote-seen-dot 一致）。
    // 用户关过一次就永久记住，不再每次进面板都骚扰；localStorage 不可用（隐私模式/被禁）
    // 时 read 返回 false 但不会抛 —— 读不到就当作「没关过」，宁可多显示一次也不报错。
    var INVITE_TIP_KEY = "dsh-remote-invite-tip-dismissed-v1";
    // 气泡的 DOM id：触发按钮用 aria-describedby 指向它（同一屏只此一处）
    var INVITE_TIP_ID = "dru-invite-tip";
    // ⚠️ 命名注意：这两个函数名**不能**叫 inviteTipDismissed —— 组件里有一个同名的 `var`
    //    （useState 值）。`var` 会提升并遮蔽整个函数体，连 `useState(inviteTipWasDismissed())`
    //    的参数都会被解析成那个尚未赋值的局部 var（undefined），导致「已关闭」记忆失效。
    function inviteTipWasDismissed() {
      try { return localStorage.getItem(INVITE_TIP_KEY) === "1"; } catch (e) { return false; }
    }
    function inviteTipDismiss() {
      try { localStorage.setItem(INVITE_TIP_KEY, "1"); } catch (e) { /* 忽略 */ }
    }

    // ── 🧰 营销入口「收纳进更多」的记忆（0.6.10）────────────────────────────
    // 产品约定（用户原话）：新用户第一次进面板**必须**看得见「升级 PRO / 带新用户换会员」
    // 两个入口，否则不知道有这两个功能；用户把它们**关掉之后**，再收进账号卡的「更多」里，
    // 「让整个功能使用界面更加清爽，将商业化的逻辑稍微隐藏到深一层」。
    //
    // 触发信号**复用已有的那一个**：邀请引导气泡右上角的 ✕（见 renderInviteTip）。它天然就是
    // 「用户看到了、并且关掉了」的表达，不再另造一个竞争状态（两个开关会互相打架）。
    //
    // 🔒 键名与 INVITE_TIP_KEY **并列、不复用**：老键一个字节都不改，含义仍然是「气泡已关」；
    //    这里另外记一笔「营销入口已收纳」。两者是同一次点击触发的**两个概念**（气泡 ≠ 收纳），
    //    分开存才能在日后单独调整其中一个而不会互相污染。
    // localStorage 不可用（隐私模式/被禁）时与老键同款降级：读不到 = 没收纳（宁可多显示一次，
    // 也不报错、更不把功能藏起来 —— 藏了用户就找不到升级入口了）。
    var MKT_MORE_KEY = "dsh-remote-marketing-more-v1";
    // 「更多」的 DOM id：触发按钮用 aria-controls 指向内容体（内容体始终在 DOM 里，收起时 hidden）。
    var MKT_MORE_TOGGLE_ID = "dru-account-more";
    var MKT_MORE_BODY_ID = "dru-account-more-body";
    function mktMoreWasFolded() {
      try { return localStorage.getItem(MKT_MORE_KEY) === "1"; } catch (e) { return false; }
    }
    function mktMoreFold() {
      try { localStorage.setItem(MKT_MORE_KEY, "1"); } catch (e) { /* 忽略 */ }
    }
    /** 给单个设置页导航栏目按钮挂红点（幂等）。 */
    function dotInject(cell) {
      try {
        if (cell.querySelector(".dru-reddot")) return;
        cell.style.position = "relative";
        var dot = document.createElement("span");
        dot.className = "dru-reddot";
        dot.setAttribute("aria-hidden", "true");
        cell.appendChild(dot);
        cell.addEventListener("click", function onDotCellClick() {
          dotMarkSeen();
          cell.removeEventListener("click", onDotCellClick);
        });
      } catch (e) {}
    }
    /** 扫描设置页导航，找到「远程访问」栏目按钮后注入红点。 */
    function dotScan() {
      if (dotSeen()) return;
      var cells = document.querySelectorAll("button");
      for (var i = 0; i < cells.length; i++) {
        var c = cells[i];
        // 语义化匹配：设置页导航按钮（navCell）+ 栏目名「远程访问」。
        // class 为 shell 的 hashed 类名，取子串匹配避免依赖具体 hash；
        // 若未来 hash 变化导致匹配失败，仅红点不显示，栏目本身不受影响。
        if (String(c.className || "").indexOf("navCell") === -1) continue;
        if ((c.textContent || "").indexOf("远程访问") === -1) continue;
        dotInject(c);
      }
    }
    /** 开始监听设置页打开（首次安装期间有效；点击后自动停止）。 */
    function dotWatch() {
      if (dotSeen()) return;
      if (window.__dshRemoteDotWatch) return;
      window.__dshRemoteDotWatch = true;
      try {
        var obs = new MutationObserver(function () { dotScan(); });
        obs.observe(document.body, { childList: true, subtree: true });
        window.__dshRemoteDotObs = obs;
      } catch (e) {}
      dotScan();
    }

    // ── 侧栏「远程访问」快捷按钮（2026-09 恢复注入：与官方「设置」按钮共存、不遮挡） ──
    // 用户要求：左侧官方「设置」按钮旁保留「远程访问」入口。实现为独立 <button id=dru-nav-remote>
    // （绝不 clone 官方按钮 → 不继承官方事件委托/点击热区），插在官方「设置」按钮之前；
    // 点击 → 打开官方设置页「远程访问」栏目。全程不点工作区会话内容：
    //   - 候选一律限定为官方导航（class 含 navCell / 位于导航容器内）+ 短文本/aria 精确匹配；
    //   - 命中排除自身与“菜单/更多”语义节点；
    //   - 栏目未开时先点官方「设置」，再轮询(≤3s)补点「远程访问」栏目项。
    var NAV_ENTRY_ID = "dru-nav-remote";
    var NAV_TEXT_MAX = 10;
    var NAV_POLL_MAX = 20;
    var NAV_BAD_RE = /(^|[^a-z0-9])(menu|context|more|kebab|dropdown|popover|toolbar)($|[^a-z0-9])/i;
    function navCleanText(el) { try { return (el.textContent || "").replace(/\s+/g, " ").trim(); } catch (e) { return ""; } }
    function navAttrOf(el) {
      try { return String(el.getAttribute("aria-label") || el.getAttribute("title") || "").trim(); } catch (e) { return ""; }
    }
    function navCellLike(el) {
      try {
        var cls = String(el.className || "");
        if (cls.indexOf("navCell") !== -1) return true;
        return !!el.closest('[role="navigation"], nav, [class*="sidebar" i], [class*="sidenav" i], [class*="appnav" i], [class*="navRail" i]');
      } catch (e) { return false; }
    }
    /**
     * 是否位于「设置」弹层内部。
     *
     * 🔴 这一条是 2026-10-09 桌面端故障的根治点。官方设置面板本身就是一个
     * `role="dialog" aria-modal="true"` 的弹层（0.2 实测，见 ui-settings-general 的 SettingsRoot），
     * 它的左侧栏目同样长得像「导航」（`nav` + `navCell`），于是会被 navCellLike 命中。
     * 旧代码用「文本包含『设置』」去找侧栏那颗齿轮按钮 —— 而弹层里的第一项叫
     * **「通用设置」**，`indexOf("设置") !== -1` 直接命中，注入按钮就被塞进了
     * 设置面板的栏目列表最上面（用户反馈的「植入错了地方」）。
     */
    function navInDialog(el) {
      try { return !!el.closest('[role="dialog"], [aria-modal="true"]'); } catch (e) { return false; }
    }
    /**
     * 官方「设置」触发器（侧栏那颗齿轮按钮）—— **只认语义锚点**。
     *
     * 两个版本（Web 0.1.x / 桌面端 0.2）的触发器都是同一个形状（各自实测源码一致）：
     *   `<button aria-label="设置" aria-haspopup="dialog" aria-expanded=…>`，外层 `…triggerRow`。
     * `aria-haspopup="dialog"` 是**语言无关**的语义标记，比匹配文案稳（换语言/换文案都不失效）。
     * 找不到就**不注入** —— 宁可不显示快捷入口，也绝不把按钮塞到别人家的面板里。
     */
    /**
     * 官方「设置」触发器的**候选列表**（设置-like 的排前面）。
     *
     * 🔴 2026-10-10 修（用户实测"点入口没反应"）：这里以前还要求 `navCellLike(el)`
     *   —— 而桌面端侧栏那套 class 里**没有** sidebar/nav 字样（都是 `_3WPZCG_*`），
     *   于是候选全被挡掉 → 触发器 null → 点击静默返回，表现就是"点了没反应"。
     *   现在只认语义特征：`aria-haspopup="dialog"` + 不在弹层内 + 不是菜单类；
     *   其中 **带 aria-keyshortcuts / 文案或 aria-label 含「设置」** 的优先（语言无关 + 精确）。
     */
    function settingsTriggerCandidates() {
      var ranked = [];
      try {
        /* 排名而不是「谁先扫到谁」（2026-10-11 用户实测「点入口弹出的是 token 用量小弹窗」）：
             ① 官方设置槽位里的按钮 = 确定是设置触发器（sidebar.settings / settings.launcher）
             ② 带快捷键或文案含「设置」的弹层触发器
             ③ 其它弹层触发器（最后兜底）
           并且**排除我们自己所在的底部槽**（sidebar.footer.action）—— token 用量、其它插件按钮
           都在那一块，它们同样带 aria-haspopup=dialog，正是「点错弹窗」的来源。
           只用 closest 判容器、不做后代选择器：任何 DOM 实现（含测试替身）都支持。 */
        var cands = document.querySelectorAll('button[aria-haspopup="dialog"], [aria-haspopup="dialog"]');
        for (var i = 0; i < cands.length; i++) {
          var el = cands[i];
          if (!el || el.id === NAV_ENTRY_ID) continue;   // 排除我们自己的入口
          if (navInDialog(el)) continue;                 // 弹层内的（关闭键/栏目）一律不要
          try { if (el.closest && el.closest('[data-slot="sidebar.footer.action"]')) continue; } catch (eF) { /* 忽略 */ }
          if (NAV_BAD_RE.test(String(el.className || ""))) continue;
          /* 🔴 2026-10-11 用户实测「点入口弹出的是本轮用量」：那次弹窗锚在**右上角**，
             说明候选里混进了**顶栏**的按钮（用量/上下文那些同样带 aria-haspopup="dialog"）。
             这里加几何闸门：只认**侧栏范围内**的候选（左侧窄条），顶栏/内容区的按钮一律不碰。 */
          try {
            var r0 = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (r0 && (r0.width === 0 || r0.height === 0)) continue;      // 不可见
            if (r0 && r0.left > 360) continue;                            // 明显在右侧（顶栏/内容区）
          } catch (e0) { /* 拿不到几何信息就放行（老宿主/测试替身） */ }
          var inSettingsSlot = false;
          try {
            inSettingsSlot = !!(el.closest && el.closest('[data-slot="sidebar.settings"], [data-slot="settings.launcher"]'));
          } catch (e1) { inSettingsSlot = false; }
          var label = String(navAttrOf(el) || navCleanText(el) || "");
          var hasShortcut = !!(el.getAttribute && el.getAttribute("aria-keyshortcuts"));
          var rank = inSettingsSlot ? 0 : ((hasShortcut || /设置|Settings/i.test(label)) ? 1 : 2);
          ranked.push({ el: el, rank: rank, order: i });
        }
        ranked.sort(function (a, b) { return (a.rank - b.rank) || (a.order - b.order); });
        return ranked.map(function (x) { return x.el; });
      } catch (e) { return ranked.map(function (x) { return x.el; }); }
    }
    /** 官方「设置」触发器（首选候选，保持旧名字给测试与调用方用）。 */
    function pickSettingsTrigger() {
      var list = settingsTriggerCandidates();
      return list.length ? list[0] : null;
    }
    /**
     * 按文案/aria-label 找导航项。
     * @param {string} token 目标文案（如「远程访问」「设置」）
     * @param {{exactOnly?:boolean, insideDialog?:boolean}} [opts]
     *   exactOnly=true 只接受完全相等；insideDialog 限定是否必须在设置弹层内。
     *   无论哪种模式：**精确相等优先于子串**（老代码只要子串命中就返回，误伤面很大）。
     */
    function pickNavByToken(token, opts) {
      var exactOnly = !!(opts && opts.exactOnly);
      var insideDialog = opts ? opts.insideDialog : undefined;
      try {
        var els = document.querySelectorAll("button, [role='tab'], [role='menuitem'], [role='button'], a, [aria-label]");
        var loose = null;
        for (var i = 0; i < els.length; i++) {
          var el = els[i];
          if (!el || el.id === NAV_ENTRY_ID) continue; // 排除注入按钮自身(防递归)
          // 2026-10-25：新宿主把设置面板左栏的 navCell class 换掉了 → 只认 navCellLike 会漏掉
          // 「远程访问」栏目，导致入口点击静默失败（用户实测：只能从更多→设置里手动点）。
          // 在**设置弹层内**时放宽为「可见、文案精确匹配」，不再依赖 class 名。
          if (!navCellLike(el) && !(insideDialog === true && navInDialog(el))) continue;
          if (NAV_BAD_RE.test(String(el.className || ""))) continue;
          var inDlg = navInDialog(el);
          if (insideDialog === true && !inDlg) continue;
          if (insideDialog === false && inDlg) continue;
          var t = navCleanText(el);
          var at = navAttrOf(el);
          var textOK = !!(t && !/\r|\n/.test(t) && t.length <= NAV_TEXT_MAX);
          if ((textOK && t === token) || (at && at === token)) return el;              // 精确命中：立即返回
          if (!loose && ((textOK && t.indexOf(token) !== -1) || (at && at.indexOf(token) === 0))) loose = el;
        }
        return exactOnly ? null : loose;
      } catch (e) { /* 忽略 */ }
      return null;
    }
    /**
     * 从**账号菜单**里进设置（桌面端的「设置」就是账号菜单里的一项）。
     *
     * 为什么需要：桌面端侧栏底部那颗"齿轮"在 Electron 渲染器里不一定存在 —— 用户截图里
     * 底部只有「远程访问」+ 账号（高昂），「设置」在**账号菜单**里。所以当侧栏候选全部落空时，
     * 必须能"打开账号菜单 → 点设置 → 再点我们的栏目"，否则入口点下去就是没反应。
     */
    /** 设置面板是否已经打开（可见的 dialog 且含「通用设置」——它就是设置面板的标志）。 */
    function settingsDialogOpen() {
      try {
        var ds = document.querySelectorAll('[role="dialog"], [aria-modal="true"]');
        for (var i = 0; i < ds.length; i++) {
          var el = ds[i];
          if (!el.getBoundingClientRect || el.getBoundingClientRect().width === 0) continue;
          var t = String(el.textContent || "");
          if (t.indexOf("通用设置") !== -1 || t.indexOf("General") !== -1) return true;
          // 2026-10-25：新版桌面端设置面板里是「远程访问 / 通用设置…」；若宿主把「通用设置」
          // 改成了别的文案，只看它就会误判「设置没打开」→ 入口点击后一路走兜底/超时。
          if (t.indexOf("远程访问") !== -1) return true;
        }
      } catch (e) { /* 忽略 */ }
      return false;
    }

    /**
     * 这一行是不是账号菜单里的「设置」？
     * ⚠️ **只认"以设置/Settings 开头"** —— 绝不能加"以设置结尾"：账号菜单在桌面端真实文案是
     * 「设置 ⌥ ⌘ ,」（带快捷键），而以"设置"结尾的还有「**通用设置**」，
     * 那会让我们把设置面板当成账号菜单、把「通用设置」当成「设置」行（2026-10-11 两个远程访问的根因）。
     */
    function menuRowIsSettings(el) {
      try {
        var t = String(el.textContent || "").replace(/\s+/g, "").trim();
        if (!t || t.indexOf("远程访问") !== -1) return false;
        return /^(设置|Settings)/i.test(t);
      } catch (e) { return false; }
    }

    /** 账号菜单的触发器：桌面端是左下角那颗"头像 chip"（aria-label="账号菜单"）。 */
    function accountMenuTrigger() {
      try {
        var all = document.querySelectorAll('[aria-haspopup="menu"], button, [role="button"]');
        var best = null;
        for (var i = 0; i < all.length; i++) {
          var el = all[i];
          if (!el || el.id === NAV_ENTRY_ID) continue;
          var aria = String((el.getAttribute && el.getAttribute("aria-label")) || "");
          if (/账号菜单|Account menu/i.test(aria)) return el;
          // 2026-10-25（用户反馈「只能从更多→设置里打开」）：新宿主把设置收在**更多**菜单里，
          // 这里补充「更多」形态的候选（aria-label / title / 文本 / ⋯ 字形）。
          var title = String((el.getAttribute && (el.getAttribute("title") || "")) || "");
          var txt = String((el.textContent || "")).replace(/\s+/g, "");
          if (/更多|More|菜单|Menu/i.test(aria + " " + title)) {
            var rMore = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (!rMore || (rMore.width > 0 && rMore.height > 0)) return el;
          }
          if (/^(更多|More|⋯|\.\.\.)$/i.test(txt) && el.getAttribute && el.getAttribute("aria-haspopup")) return el;
          var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (!best && r && r.width > 0 && r.left < 360 && r.top > 300
              && String((el.getAttribute && el.getAttribute("aria-haspopup")) || "") === "menu") best = el;
        }
        return best;
      } catch (e) { return null; }
    }

    /**
     * 兜底：从**账号菜单**进设置（桌面端的「设置」就在账号菜单里）。
     * 这是唯一在真机上验证过能打开设置面板的路径 —— 但账号菜单会闪现一下，所以：
     *   · 只在侧栏候选与快捷键都失败后才用（见 openRemoteSettings）；
     *   · 轮询间隔压到 40ms，菜单可见时间≈一两帧，尽量不打扰。
     */
    function openSettingsViaAccountMenu() {
      try {
        var trigger = accountMenuTrigger();
        navTrace("menu:trigger=" + (trigger ? "found" : "none"));
        if (!trigger) return;
        try { trigger.click(); } catch (e) { return; }
        var tries = 0;
        var iv = setInterval(function () {
          tries += 1;
          var menus = document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"]');
          for (var i = 0; i < menus.length; i++) {
            var m = menus[i];
            if (!m.getBoundingClientRect || m.getBoundingClientRect().width === 0) continue;
            if (String(m.textContent || "").indexOf("通用设置") !== -1) continue;   // 那是设置面板，不是账号菜单
            var items = m.querySelectorAll ? m.querySelectorAll('button, [role="menuitem"]') : [];
            for (var k = 0; k < items.length; k++) {
              if (!menuRowIsSettings(items[k])) continue;
              navTrace("menu:settings-row-clicked");
              clearInterval(iv);
              try { items[k].click(); } catch (e2) { /* 忽略 */ }
              var tries2 = 0;
              var iv2 = setInterval(function () {
                tries2 += 1;
                var cell = pickNavByToken("远程访问", { insideDialog: true });
                if (cell) { navTrace("menu:section-clicked"); clearInterval(iv2); cell.click(); }
                else if (tries2 >= NAV_POLL_MAX) { navTrace("menu:section-timeout"); clearInterval(iv2); }
              }, 120);
              try { if (iv2 && typeof iv2.unref === "function") iv2.unref(); } catch (e3) { /* 忽略 */ }
              return;
            }
          }
          if (tries >= 30) { navTrace("menu:timeout"); clearInterval(iv); }   // 30×40ms≈1.2s
        }, 40);
        try { if (iv && typeof iv.unref === "function") iv.unref(); } catch (e4) { /* 忽略 */ }
      } catch (e) { /* 忽略 */ }
    }

    /**
     * 用**官方设置快捷键**（⌥⌘, / Alt+Meta+,）打开设置面板。
     *
     * 为什么用快捷键而不是"点账号菜单里的设置"（2026-10-11 用户反馈）：
     *   桌面端侧栏没有设置齿轮，只能从账号菜单进 —— 但那会让**账号菜单先弹出来再关掉**，
     *   用户的原话是「会触发一个小弹窗……有一瞬间会闪出一下，体验不好」。
     *   实测（探测在桌面渲染器里验证）：向 document 派发一次
     *   `keydown {key:",", metaKey:true, altKey:true}` 就能**直接**打开设置面板，没有任何中间弹层。
     *   快捷键取自设置行自带的 `aria-keyshortcuts="Alt+Meta+,"`（宿主自己的约定）。
     */
    function openSettingsViaShortcut() {
      try {
        navTrace("open:shortcut-dispatch");
        var ev = new KeyboardEvent("keydown", {
          key: ",", code: "Comma", metaKey: true, altKey: true, bubbles: true, cancelable: true
        });
        document.dispatchEvent(ev);
        var tries = 0;
        var iv = setInterval(function () {
          tries += 1;
          var cell = pickNavByToken("远程访问", { insideDialog: true });
          if (cell) { navTrace("open:shortcut-section-clicked"); clearInterval(iv); cell.click(); return; }
          if (tries >= 6) {                     // ~0.6s 还没开 → 桌面端快捷键可能是**原生菜单加速键**（合成事件打不动）
            clearInterval(iv);
            if (!settingsDialogOpen()) { navTrace("open:shortcut-no-effect→account-menu"); openSettingsViaAccountMenu(); }
            else navTrace("open:shortcut-dialog-but-no-section");
          }
        }, 100);
        try { if (iv && typeof iv.unref === "function") iv.unref(); } catch (eV) { /* 忽略 */ }
      } catch (e) { navTrace("open:shortcut-error:" + (e && e.message)); }
    }

    /**
     * 打开「远程访问」设置栏目。
     * 栏目已渲染 → 直接点；否则**依次试每个"设置"候选**：点一下 → 轮询 ≤3s 看栏目出没出来 →
     * 没出来就换下一个候选。为什么要逐个试（2026-10-10）：桌面端侧栏可能同时有多个
     * `aria-haspopup="dialog"`（账号/更多…），认错了就会"点了没反应"；逐个试则只要有**一个**
     * 能打开设置面板，入口就一定能用。
     */
    function openRemoteSettings() {
      try {
        navTrace("open:enter");
        var cell = pickNavByToken("远程访问", { insideDialog: true });
        if (cell) { navTrace("open:section-already-visible"); cell.click(); return; }
        var cands = settingsTriggerCandidates();
        navTrace("open:cands=" + cands.length);
        if (!cands.length) { navTrace("open:no-sidebar-cands→shortcut"); return openSettingsViaShortcut(); }
        var idx = 0;
        var tryNext = function () {
          if (idx >= cands.length) { navTrace("open:sidebar-cands-exhausted→shortcut"); return openSettingsViaShortcut(); }   // 侧栏里找不到触发器 → 走账号菜单
          var el = cands[idx++];
          try { el.click(); } catch (eClick) { return tryNext(); }
          var tries = 0;
          var iv = setInterval(function () {
            tries++;
            var c2 = pickNavByToken("远程访问", { insideDialog: true });
            if (c2) { clearInterval(iv); c2.click(); return; }
            if (tries >= NAV_POLL_MAX) { clearInterval(iv); tryNext(); }   // 这个候选没打开设置 → 换下一个
          }, 150);
          try { if (iv && typeof iv.unref === "function") iv.unref(); } catch (eIv) { /* 忽略 */ }
        };
        tryNext();
      } catch (e) { /* 忽略 */ }
    }
    /**
     * 打开「远程访问」栏目的入口（供官方槽位里的按钮调用）。
     * 由下面的导航模块赋值 —— 让"入口在哪渲染"与"点了怎么打开"彻底解耦。
     */
    var remoteNavOpen = null;

    /**
     * 入口点击链路的**现场追踪**（有界 40 条，挂在 `window.__druNavTrace`）。
     * 为什么值得常驻：这类"点了没反应"的问题跨了"侧栏候选 → 账号菜单 → 设置面板"三步，
     * 光看界面分不清卡在哪一步（本次排查就是靠它定位到「设置 ⌥⌘,」文案不匹配）。
     * 只写内存、不含隐私，出问题时让用户执行 `copy(window.__druNavTrace)` 即可。
     */
    function navTrace(step) {
      try {
        var w = window;
        if (!w.__druNavTrace) w.__druNavTrace = [];
        w.__druNavTrace.push(String(step));
        if (w.__druNavTrace.length > 40) w.__druNavTrace.shift();
      } catch (e) { /* 忽略 */ }
    }

    /* 📱 侧栏底部的「远程访问」入口（2026-10-10 三修：改用**官方槽位**）。====================
       前两次都栽在"自己找 DOM 落点"上：
         · 一修前：按文案包含「设置」找锚点 → 命中的是设置面板里的「通用设置」→ 按钮跑到设置面板顶部；
         · 二修：改成只认 aria-haspopup="dialog" 且必须在弹层外 → 桌面端侧栏那颗齿轮不满足
           navCellLike，于是**干脆不注入**（用户看到的就是"那个位置是空的"）。
       而宿主本来就为这个位置提供了官方列表槽 `sidebar.footer.action`（0.1.x 与 0.2 都有；
       0.2 实测该槽就在侧栏底部、且**当前是空的**）—— 位置、宽度、折叠态全由宿主负责。
       所以这里不再注入任何 DOM，直接注册进槽位。id 仍保留 `dru-nav-remote`：
       公告徽标 / 首次红点那套按 id 取节点的既有逻辑因此不用改。 */
    /* 📱 独立「远程访问」弹层（2026-10-25 用户拍板）：
       桌面端点击侧栏入口时，不再去"点官方设置/找栏目"（宿主一改版就点错或没反应，
       实测会点到左上角「更多→浏览插件」），而是弹出我们自己的一份设置页。
       「设置 → 远程访问」栏目保留，正常从官方设置页进入的用户仍走那条路。
       实现上用 shell.overlay 槽（宿主最上层，不受侧栏容器裁剪），组件常驻、按事件开关。 */
    var standaloneOverlayMounted = false;
    function openRemoteStandalonePanel() {
      try { window.dispatchEvent(new CustomEvent("dsh-remote:open-standalone")); } catch (e) { /* 忽略 */ }
    }
    function RemoteStandaloneOverlay() {
      var st = useState(false);
      var open = st[0];
      var setOpen = st[1];
      useEffect(function () {
        standaloneOverlayMounted = true;
        function onOpen() { try { setOpen(true); } catch (e) { /* 忽略 */ } }
        function onKey(e) {
          if (!e) return;
          if (e.key === "Escape" || e.keyCode === 27) { try { setOpen(false); } catch (e2) { /* 忽略 */ } }
        }
        try {
          window.addEventListener("dsh-remote:open-standalone", onOpen);
          window.addEventListener("keydown", onKey);
        } catch (e3) { /* 忽略 */ }
        return function () {
          standaloneOverlayMounted = false;
          try {
            window.removeEventListener("dsh-remote:open-standalone", onOpen);
            window.removeEventListener("keydown", onKey);
          } catch (e4) { /* 忽略 */ }
        };
      }, []);
      if (!open) return null;
      var dark = false;
      try { dark = !!document.body && document.body.hasAttribute("data-ds-dark-theme"); } catch (e5) { /* 忽略 */ }
      return h("div", {
        className: "dru-standalone-overlay",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "远程访问",
        onClick: function (e) { if (e && e.target === e.currentTarget) setOpen(false); }
      },
        h("div", { className: "dru-standalone-card", "data-dru-theme": dark ? "dark" : "light" },
          h("div", { className: "dru-standalone-head" },
            h("b", { className: "dru-standalone-title" }, "📱 远程访问"),
            h("button", {
              type: "button",
              className: "dru-standalone-close",
              "aria-label": "关闭",
              onClick: function () { setOpen(false); }
            }, "×")),
          h(RemoteControlSection, { standalone: true })
        ));
    }

    function RemoteNavEntry(props) {
      var wide = !(props && props.wide === false);
      var seenArr = useState(false);
      var clicked = seenArr[0];
      var setClicked = seenArr[1];
      var showDot = !clicked && !dotSeen();
      return h("button", {
        type: "button",
        id: NAV_ENTRY_ID,
        className: "dru-foot-entry",
        title: "打开「远程访问」设置",
        "data-dru-remote": "1",
        onClick: function (e) {
          try { e.preventDefault(); } catch (err) { /* 忽略 */ }
          setClicked(true);
          dotMarkSeen();                       // 用过入口 = 已了解位置 → 收起首次红点
          // 2026-10-25（用户拍板）：优先弹**我们自己的独立设置页**（不再依赖官方设置面板 DOM）；
          // 只有宿主没有 shell.overlay 槽（极老版本）时才退回旧的"打开官方设置栏目"链路。
          try {
            openRemoteStandalonePanel();
            setTimeout(function () {
              if (!standaloneOverlayMounted) {
                try { openRemoteSettings(); } catch (e2) { /* 忽略 */ }
              }
            }, 150);
          } catch (errOpen) { /* 绝不因打开失败抛到宿主 */ }
        }
      }, [
        h("span", { className: "ico", key: "ico" }, "📱"),
        wide ? h("span", { className: "lbl", key: "lbl" }, "远程访问") : null,
        showDot ? h("span", { className: "dru-nav-remote-dot", key: "dot" }) : null
      ]);
    }

    /* 📱 账号菜单里的入口（2026-10-11 用户指定位置：「放在设置那一行的上面，小弹窗里面」）。
       ────────────────────────────────────────────────────────────────────────────
       那个「小弹窗」= 桌面端自带的**账号菜单**（设置 / 意见反馈 / 登录 / 更多），由
       `@deepseek-ai/dsh-client-ui-settings-account` 渲染（它只在桌面渲染器里注册，且有
       `dshDesktop` 判断）。它**没有给插件留任何菜单槽位**（该包只注册 shell.overlay /
       settings.models.sign-in / shell.quota-notice），所以放进它只能做 DOM 插入。
       因此这里的写法刻意保守：
         · 只在"确实是账号菜单"（含「意见反馈」这一独有文案）的浮层里动手，别的浮层一律不碰；
         · 幂等（插过就跳过）；找不到「设置」那一行就**什么都不做**（绝不猜位置）；
         · 只用自己创建的 button（**不 cloneNode** —— 克隆会继承官方事件委托，历史故障）；
         · 整段 try/catch，任何异常都不影响面板本身。
       失败的可见后果只是"弹窗里没有这一项"，侧栏那个官方槽位入口仍然在。 */
    function navEnsureStart() {
      if (window.__dshRemoteNavStarted) return;
      window.__dshRemoteNavStarted = true;
      try { window.__dshRemoteNav = { open: openRemoteSettings }; } catch (e) {}
      navTrace("adapter-ready");
      // ⚠️ 这里**不再**做 DOM 注入（见 RemoteNavEntry 的注释）：入口由官方槽位渲染。
      //    保留本函数只为实现"继续暴露 window.__dshRemoteNav"（老调用方与诊断仍在用）。
      try { if (typeof openRemoteSettings === "function") remoteNavOpen = openRemoteSettings; } catch (e) { /* 忽略 */ }
    }

    // ══ 📣 公告（0.6.18）模块级状态 ═══════════════════════════════════════════
    //
    // 契约：服务端公告契约文档（冻结 v1）（冻结 v1）+ 926 迭代 §1（`client=desktop`）。
    //   GET  /dsh-remote/announcements?client=desktop → { bubble_enabled, items[], unread_count, popup|null }
    //   POST /dsh-remote/announcements/click { id }   → 记 clicked_at（= 已读上报；现契约**没有** /read）
    //
    // 🔴 三条硬约束（每条都对应一个真实会踩的坑）：
    //
    // ① **绝不轮询**：服务端 GET 是「判定即记账」—— 命中弹窗候选就写 shown_at。
    //    轮询/重复拉取会把本来该弹给用户的公告**静默消耗掉**（用户永远看不到，后台却显示"已曝光"）。
    //    所以自动拉取用 sessionStorage 标记「每次页面加载只拉一次」；用户主动打开面板要看列表时
    //    才允许再拉一次（那是他自己的动作，且**只用于列表，绝不用它的返回值去弹窗**）。
    //
    // ② **apply() 里绝不碰产品 DOM**：客户端插件入口跑在 app mount **之前**，那时页面里
    //    还没有任何产品节点（连 body 结构都未必就绪）。所有 UI 都交给 slot；这里只做"拉一次数据"。
    //
    // ③ **服务端才是已读权威**：`dsh web` 没显式指定端口时 origin 每次都可能变，
    //    而 localStorage 按 origin 隔离 —— 本地记忆**只当 60s 级防抖**，绝不能当"已读"。
    //    同理，本地"同 id 不再弹"只是"服务端已经不给"的镜像，不是我们自己判的。
    var ANN_PULLED_KEY = "dsh-remote-ann-pulled-v1";   // sessionStorage：本页已自动拉过
    var ANN_POPUP_KEY = "dsh-remote-ann-popup-v1";     // localStorage：弹窗防抖记忆（作用域见 annScopeOf）
    var ANN_REPEAT_MS = 60 * 1000;                     // popup.always 的本地去抖窗口（契约 §3 要求客户端兜底）
    var ANN_ITEM_MAX = 50;                             // 单次渲染上限（防御：服务端异常下发巨量条目）
    /**
     * 公告的内存快照 + 订阅（用 useSyncExternalStore 暴露给面板与弹窗）。
     * 之所以是模块级的：拉取发生在 apply() 里（组件还没挂载），而消费方有两个
     * （设置面板的卡片 / shell.overlay 上的弹窗），模块级 store 才能让两边看到同一份数据。
     */
    var annRetryCount = 0;   // 公告首次拉取瞬态失败的有界重试计数（成功即清零）
    var annState = {
      ok: false,          // 拉取成功且结构是我们认识的那一种（老服务端 404 / 结构不符 → 一直是 false）
      bubble: false,      // bubble_enabled === true 才置真（字段缺失一律当 false = fail closed）
      items: [],
      unread: 0,
      popup: null,        // 待弹出的那一条（仅自动拉取会置；面板主动刷新不置）
      scope: "anon",      // 本地防抖的作用域（账号/设备）——由面板拿到 st 后回填
    };
    var annVersion = 0;
    var annListeners = new Set();
    function annSnapshot() { return annVersion; }
    function annSubscribe(cb) {
      annListeners.add(cb);
      return function () { annListeners.delete(cb); };
    }
    function annEmit() {
      annVersion++;
      // 订阅者（React 组件）出错绝不连坐其他人；侧栏徽标是 DOM 订阅者，也一并在这里刷新。
      annListeners.forEach(function (l) { try { l(); } catch (e) { /* 忽略 */ } });
      annRenderNavBadge();
    }
    /** 本地防抖记忆的作用域：按账号（掩码手机号）优先，其次设备，都没有才 anon。 */
    function annScopeKey() {
      return ANN_POPUP_KEY + ":" + (annState.scope || "anon");
    }
    function annSetScope(v) {
      var next = String(v || "").trim() || "anon";
      if (next === annState.scope) return;
      annState.scope = next;
      annEmit();
    }
    /**
     * 读本地弹窗记忆。
     *
     * 🔒 关键细节：**扫全部作用域键**，取时间最新的一条 —— 而不是只读当前作用域那一个键。
     *    原因：自动拉取发生在 apply() 里（app mount 之前），那一刻面板还没渲染，
     *    `annState.scope` 仍是默认的 "anon"；等面板渲染出账号并回填 scope 时，弹窗可能早就判完了。
     *    只看当前作用域键会导致"弹出决策用 anon、记已读用手机号"两把钥匙对不上 ——
     *    表现为**同一条公告每次开页面都弹一遍**（防打扰彻底失效）。
     *    扫全量则与作用域无关，代价是多次弹窗的选择变保守（宁可少弹），这正是我们要的方向。
     * 坏数据/不可用一律当"没记过"（宁可多弹一次，也不要因为 localStorage 抛异常而静默失效）。
     */
    function annPopMemo() {
      try {
        var prefix = ANN_POPUP_KEY;
        var n = 0;
        try { n = Number(localStorage.length) || 0; } catch (e) { n = 0; }
        var best = null;
        for (var i = 0; i < n; i++) {
          var k = null;
          try { k = localStorage.key(i); } catch (e) { k = null; }
          if (!k || k.indexOf(prefix) !== 0) continue;
          var v = null;
          try { v = JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { v = null; }
          if (!v || !isFinite(Number(v.id))) continue;
          if (!best || Number(v.at || 0) > Number(best.at || 0)) best = v;
        }
        if (best) return best;
      } catch (e) { /* 落到单键读 */ }
      try { return JSON.parse(localStorage.getItem(annScopeKey()) || "null"); } catch (e) { return null; }
    }
    function annPopRemember(id) {
      try { localStorage.setItem(annScopeKey(), JSON.stringify({ id: id, at: Date.now() })); } catch (e) { /* 忽略 */ }
    }
    /**
     * 归一化服务端响应。**认识不了的一律返回 null**（fail closed）：
     *   · 不是对象 / ok:false / 404 体          → null
     *   · bubble_enabled 缺失或非 true           → false（后台没开入口，绝不猜成开）
     *   · items 缺失/非数组                      → []
     *   · popup 缺失/没有 id / id 不是有限数     → null（**绝不能**把"缺字段"当成"有公告"弹一个空窗）
     * unread_count 非法时退回"数 items 里 unread 的条数"，而不是编一个 0（0 会让徽标消失）。
     */
    function annNormalize(b) {
      if (!b || typeof b !== "object" || Array.isArray(b)) return null;
      if (b.ok === false) return null;
      var rawItems = Array.isArray(b.items) ? b.items : [];
      var items = [];
      for (var i = 0; i < rawItems.length && items.length < ANN_ITEM_MAX; i++) {
        var it = rawItems[i];
        if (!it || typeof it !== "object") continue;
        var id = Number(it.id);
        if (!isFinite(id)) continue;                     // 没有 id 的条目点不了、也上报不了 → 直接丢
        items.push({
          id: id,
          title: typeof it.title === "string" ? it.title : "",
          body: typeof it.body === "string" ? it.body : "",
          image: typeof it.image === "string" ? it.image : "",
          pinned: it.pinned === 1 || it.pinned === true,
          created_at: Number(it.created_at) || 0,
          // unread 缺失 → 当成**已读**（宁可不显示红点，也不要把已读的重新标成未读骗点击）
          unread: it.unread === true,
        });
      }
      var unread = Number(b.unread_count);
      if (!isFinite(unread) || unread < 0) {
        unread = items.filter(function (x) { return x.unread; }).length;
      }
      var popup = null;
      var p = b.popup;
      if (p && typeof p === "object" && !Array.isArray(p)) {
        var pid = Number(p.id);
        if (isFinite(pid)) {
          popup = {
            id: pid,
            title: typeof p.title === "string" ? p.title : "",
            body: typeof p.body === "string" ? p.body : "",
            image: typeof p.image === "string" ? p.image : "",
          };
        }
      }
      return { bubble: b.bubble_enabled === true, items: items, unread: Math.max(0, Math.floor(unread)), popup: popup };
    }
    /**
     * 本次响应要不要弹？
     *   · 服务端没给 popup → 不弹（老后台 / 运营没开 / once 模式已记账过）
     *   · 本地记忆里**同一条**在 60s 内弹过 → 不弹（`always` 模式的防抖）
     *
     * ⚠️ 为什么用"id + 60s 时间窗"而不是"同 id 永不再弹"：响应里**没有** `mode` 字段
     *    （契约 §3 的 popup 只有 id/title/body/image），客户端根本区分不出 once / always。
     *    这个规则的语义是两者的**安全超集**：
     *      · once：服务端记账后**不再返回**这条 → 本地永远没机会再弹（等价于"永不再弹"）；
     *      · always：服务端每次都返回 → 本地把频率压到 ≥60s 一次。
     *    反过来说：**绝不能**把它做成"同 id 永久记住" —— 那会把服务端的 always
     *    静默压成 once（契约 §3 明确警告过服务端不得这么"优化"，客户端同理）。
     */
    function annShouldPopup(popup) {
      if (!popup) return false;
      var memo = annPopMemo();
      if (memo && Number(memo.id) === popup.id && Date.now() - Number(memo.at || 0) < ANN_REPEAT_MS) return false;
      return true;
    }
    /** 侧栏「📱 远程访问」入口上的未读数字徽标（模块级 DOM 维护；徽标优先于首次引导红点）。 */
    function annRenderNavBadge() {
      try {
        var btn = document.getElementById(NAV_ENTRY_ID);
        if (!btn) return;
        var old = btn.querySelector(".dru-nav-remote-badge");
        var show = !!(annState.ok && annState.bubble && annState.unread > 0);
        if (!show) {
          if (old && old.parentNode) old.parentNode.removeChild(old);
          return;
        }
        var txt = annState.unread > 9 ? "9+" : String(annState.unread);
        if (old) { if (old.textContent !== txt) old.textContent = txt; return; }
        var b = document.createElement("span");
        b.className = "dru-nav-remote-badge";
        b.setAttribute("aria-hidden", "true");   // 纯装饰：可访问名字来自按钮文字
        b.textContent = txt;
        btn.appendChild(b);
      } catch (e) { /* 忽略：徽标失败绝不影响入口本身 */ }
    }
    /**
     * 主动拉一次公告。
     * @param {{openPopup?:boolean}} [opts] openPopup=true 仅用于**每次页面加载的自动拉取**；
     *   面板主动刷新时传 false —— 用它的返回值弹窗会让"用户主动看列表"变成一次打扰。
     */
    function annFetch(opts) {
      var withPopup = !!(opts && opts.openPopup);
      return api("/dsh-remote/announcements?client=desktop").then(function (b) {
        var norm = annNormalize(b);
        if (!norm) { annState.ok = false; annState.bubble = false; annState.items = []; annState.unread = 0; annEmit(); return false; }
        annState.ok = true;
        annRetryCount = 0;
        annState.bubble = norm.bubble;
        annState.items = norm.items;
        annState.unread = norm.unread;
        if (withPopup && annShouldPopup(norm.popup)) {
          annState.popup = norm.popup;
        }
        annEmit();
        return true;
      }).catch(function (err) {
        // 404（老服务端）/ 不可达 / 超时：fail closed —— 不显示入口、不弹窗，**绝不抛**
        annState.ok = false;
        annState.bubble = false;
        annState.items = [];
        annState.unread = 0;
        annEmit();
        // 2026-10-25（用户反馈「公告板块没了」）：dsh 重启后页面常常比插件宿主路由先就绪，
        // 首次拉取失败一次，整页（sessionStorage 一次性标记）就再也没有公告入口。
        // 这里只对**瞬态失败**做有界重试（最多 2 次、间隔 1.5s/3s）；404 明确是老服务端，不重试。
        // 注意：这只发生在**失败后**，成功路径仍然严格"每次页面加载只拉一次"。
        var st = Number(err && (err.status || err.statusCode));
        if (st !== 404 && annRetryCount < 2) {
          annRetryCount += 1;
          try {
            setTimeout(function () { annFetch({ openPopup: false }); }, 1500 * annRetryCount);
          } catch (e2) { /* 忽略 */ }
        }
        return false;
      });
    }
    /** 每次页面加载的自动拉取（sessionStorage 一次性标记；已在 apply() 里整段 try/catch）。 */
    function annPullOnce() {
      try {
        if (sessionStorage.getItem(ANN_PULLED_KEY) === "1") return;  // 本页已拉过 → 绝不重复（"判定即记账"）
        sessionStorage.setItem(ANN_PULLED_KEY, "1");
      } catch (e) {
        // sessionStorage 不可用（隐私模式）：**宁可少拉一次也不要多拉**（重复拉会吃掉待弹公告），
        // 所以这里直接放弃这次自动拉取 —— 入口欠显示比"公告被静默消耗"代价小得多。
        return;
      }
      annFetch({ openPopup: true });
    }
    /** 已读上报（点击/关闭 = 同一次上报：现契约只有 /click，没有 /read）。 */
    function annReportClick(id) {
      try { post("/dsh-remote/announcements/click", { id: id }).catch(function () { /* 静默：服务端才是权威 */ }); } catch (e) { /* 忽略 */ }
    }

    // ── 🤖 微信机器人「命令帮助」镜像 ─────────────────────────────────────────
    // ⚠️ 真身是 clients/dsh-remote/wechat-channel.mjs 的 HELP_TEXT（用户在微信里看到的唯一说明书）。
    //    浏览器半与 bridge 是两个 bundle，**没有**可用的 require 通道，所以沿用本文件顶部
    //    WECHAT_FREE_CAPS 那套既定做法：这里放一份**给面板看的镜像**，由测试逐条与 HELP_TEXT
    //    对账（wechat-bot-ui.test.mjs / announcements-ui.test.mjs）。面板多写一条命令，
    //    用户照着发就会拿到"不认识这条指令" —— 所以这条测试是硬约束，不是装饰。
    //    只列**指令类**（`/xxx`）那几行：`回数字` / `直接发一句话` 属于自然语言用法，
    //    由 .dru-wx-guide 的正文讲，不进这份命令清单。
    var WECHAT_HELP_CMDS = [
      "/new <任务> 开新任务并把任务发下去",
      "/ls 列出会话，用 /use <编号> 切换",
      "/use <编号> 切换到某个会话，之后你发的话都进它",
      "/stop 中断当前会话正在跑的回合",
      "/summary 重发当前会话的最近结论",
      "/status 查看绑定与推送状态",
      "/quiet 暂停推送（回复任意消息恢复）",
      "/unbind 解除微信绑定",
      "/help 显示本帮助"
    ];

    // ══ 📶 网络延迟（0.6.18）——**绝不主动测速**，只在既有周期请求上量 ══════════
    //
    // 用户约定原话：「根据网络请求实际情况显示延迟。**不要主动测速**，可以根据最近一次心跳
    // 检测或者必要的本身有的请求来进行测算。」
    //
    // 所以这里**不新增任何请求**：面板本来就有 `/dsh-remote/status` 的周期轮询
    // （STATUS_POLL_MS）与打开面板时的一次 refresh —— 就在这两处用 performance.now() 量差值。
    // 这也是"用户真正感受到的延迟"：一次真实的同源请求往返，而不是 ping 一个假地址。
    //
    // 三条纪律：
    //   ① 只在**成功**拿到响应时记样本（失败/超时不是"延迟"，是"没有网络"，混进来会把均值拉爆）；
    //   ② 明显异常的值（>30s，多半是挂起后又被 AbortController 收掉）直接丢弃；
    //   ③ 用 EWMA（指数滑动平均）而不是"最后一次"或"全部平均"：前者会跟着一次抖动乱跳，
    //      后者对"网络刚刚变慢"反应太迟钝 —— 面板上要的是"现在大概多快"。
    var RTT_ALPHA = 0.3;                 // 新样本权重（越大越跟手，越小越平滑）
    var RTT_MAX_MS = 30000;              // 超过这个值不当样本（挂起/超时的产物，不是延迟）
    var netLat = { ms: 0, samples: 0 };
    /** 高精度时钟；没有 performance 的旧环境退回 Date.now（精度差但不会抛）。 */
    function netNow() {
      try {
        if (typeof performance !== "undefined" && performance && typeof performance.now === "function") return performance.now();
      } catch (e) { /* 忽略 */ }
      return Date.now();
    }
    /** 记一次 RTT 样本（只在成功的请求上调用，见上面的纪律 ①）。 */
    function noteRtt(ms) {
      var v = Number(ms);
      if (!isFinite(v) || v <= 0 || v > RTT_MAX_MS) return;
      netLat.ms = netLat.samples === 0 ? v : (netLat.ms * (1 - RTT_ALPHA) + v * RTT_ALPHA);
      netLat.samples++;
    }
    /**
     * 延迟 → 人话。
     * 🔒 无样本时必须说「测速中…」而**不是 0ms**：0ms 是句谎话（这个页面根本还没量过），
     *    而"测速中"如实表达了"还没有样本"。
     *    分档（2026-09-27 按用户约定放宽）：≤500 顺畅 / ≤1000 正常 / ≤2000 偏慢 / >2000 很慢 ——
     *    文本窗口的远程操作，500ms 内都算顺畅、1000ms 内正常流畅；旧 120/300 会把正常网络误报成"较慢"。
     */
    function netLatText() {
      if (!netLat.samples) return "测速中…";
      var ms = Math.max(1, Math.round(netLat.ms));
      var tone = ms <= 500 ? "顺畅" : ms <= 1000 ? "正常" : ms <= 2000 ? "偏慢" : "很慢";
      return "网络延迟 " + ms + "ms · " + tone;
    }

    // ── 宿主 API ────────────────────────────────────────────────────────────
    /**
     * 默认请求超时（0.6.7-beta.3 新增）。
     * 背景（用户实测）：node 半一旦被同步子进程调用钉死（卸载时 spawnSync 卡在 schtasks 上），
     * 请求**永远不会返回**，面板就对着一个永不结束的 spinner —— 用户只能猜。
     * 现在超时后给出明确报错（并提示"这一步可能已经在后台完成了"），而不是无限转圈。
     * 30s 足够覆盖最慢的正常路径（relay 6s + Windows 进程扫描 8s）。
     */
    var API_TIMEOUT_MS = 30000;
    function api(path, options, timeoutMs) {
      var opts = options || {};
      var timer = null;
      try {
        if (typeof AbortController === "function") {
          var ctrl = new AbortController();
          var ms = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : API_TIMEOUT_MS;
          timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }, ms);
          opts = Object.assign({}, opts, { signal: ctrl.signal });
        }
      } catch (e) { /* 无 AbortController 的旧环境：退化为无超时（不阻断使用） */ }
      var done = function () { if (timer) { clearTimeout(timer); timer = null; } };
      return fetch(path, opts).catch(function (e) {
        // AbortError → 换成用户能看懂的话（并说明服务端可能已经做完了）
        if (e && (e.name === "AbortError" || /abort/i.test(String(e.message || "")))) {
          var te = new Error("请求超时（面板等不到本机响应）。这一步可能已经在后台完成了 —— 请刷新页面查看；若 dsh web 无响应，重启一次 dsh web 即可。");
          te.timeout = true;
          throw te;
        }
        throw e;
      }).finally(done).then(function (res) {
        return res.text().then(function (text) {
          var body = null;
          try { body = JSON.parse(text); } catch (e) { body = null; }
          if (!res.ok) {
            var err = (body && (body.error || (body.body && body.body.error && (body.body.error.message || body.body.error)))) || ("HTTP " + res.status);
            var e = new Error(typeof err === "string" ? err : JSON.stringify(err));
            e.status = res.status; e.body = body;
            throw e;
          }
          return body;
        });
      });
    }
    var post = function (path, data) {
      return api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data || {}) });
    };
    /** 带自定义超时的 POST（用于卸载这类"可能拖住"的操作）。 */
    var postWithTimeout = function (path, data, timeoutMs) {
      return api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data || {}) }, timeoutMs);
    };

    // ── 交流群（二维码由图层面板上传统一配置,node 半经公开配置下发） ─────────
    // 设置面板「加入交流群」按钮与用户反馈页都展示同一张码;未配置(qrcode 为空)→ 不展示任何入口。
    var COMMUNITY_TTL_MS = 5 * 60 * 1000; // 面板/反馈卡共用缓存:5 分钟内不重复请求
    var communityCache = { at: 0, data: null };
    /** 取交流群信息(模块级缓存;失败视为未配置,不打扰用户)。 */
    function loadCommunity(force) {
      if (!force && communityCache.data && Date.now() - communityCache.at < COMMUNITY_TTL_MS) {
        return Promise.resolve(communityCache.data);
      }
      return api("/dsh-remote/community").then(function (b) {
        communityCache = { at: Date.now(), data: { qrcode: (b && b.qrcode) || "", wechat: (b && b.wechat) || "" } };
        return communityCache.data;
      }).catch(function () {
        communityCache = { at: Date.now(), data: { qrcode: "", wechat: "" } };
        return communityCache.data;
      });
    }

    // ── 登录后首次加载的自愈（0.6.1） ───────────────────────────────
    // 现象（首次安装后立即登录）：面板在 loggedIn 翻真的瞬间就请求 /dsh-remote/access-key 与
    // /dsh-remote/mobile-sessions；此时中继握手可能尚未就绪（bridge 刚被重启、device-login 共享密钥
    // 刚补齐或正在轮换、中继冷启动/网络抖动），旧版只报一次红字且不重试——必须手动刷新页面才行。
    // 现在：可重试类失败按退避自动重试（成功即自动清除红字），并给红字配「重试」按钮。
    var LOGIN_LOAD_RETRY_MS = [1200, 3000, 6000];

    /** node 半标记 retryable（中继未就绪）或网络/5xx → 值得自动重试；未登录/密码失效不重试。 */
    function retryableFail(e) {
      var body = e && e.body;
      if (body && body.retryable === true) return true;
      if (body && typeof body.hint === "string" && /^relay_/.test(body.hint)) return true;
      var st = e && e.status;
      if (typeof st !== "number") return true;       // fetch 本身失败（网络中断/被中止）
      return st === 0 || st === 408 || st === 429 || st >= 500;
    }

    /** 定时器节流：tests/SSR 环境没有 setTimeout 时静默降级（不抛错、不阻塞面板）。 */
    function later(fn, ms) {
      try { return setTimeout(fn, ms); } catch (e) { return null; }
    }
    function clearLater(t) {
      if (t == null) return;
      try { clearTimeout(t); } catch (e) { /* 忽略 */ }
    }

    // ── 设备超额锁定（契约 docs/device-overquota-lock-contract.md §8）─────────────
    /**
     * 「设备被超额锁定」的统一文案（远程访问红条 / 后台服务卡共用，避免两处各写一套漂移）。
     * 契约 §8.1 要求同时讲清三件事：① 当前套餐可同时用 N 台；② 两条出路（升级 Pro Max / 解绑）；
     * ③ 解绑或升级后**本机会自动解锁**（不是"点重试直到成功"，也不能暗示无限重试）。
     * @param {number|null} limit 服务端给的可用额度；null/未知时用 N 占位
     */
    function lockedPanelDetail(limit) {
      var n = (limit === 0 || limit) ? String(limit) : "N";
      return "本机已被锁定（当前套餐可同时使用 " + n + " 台）。"
        + "升级 Pro Max 可多台设备同时使用；或到手机端「管理电脑」解绑其他设备后本机会自动解锁。";
    }
    /**
     * 从云端地址派生「升级 Pro Max」页 URL：`https://host/app/…` → `https://host/app/promo`。
     * **不硬编码任何域名**（官方/自建/测试环境都走同一个派生规则）；拿不到地址返回 ""，
     * 调用方回退到既有「带登录态升级」通道（openUpgradeAuth）。
     */
    function upgradePromoUrlOf(base) {
      var s = String(base || "");
      if (!s) return "";
      try {
        var origin = s.split("/app")[0];
        if (origin && /^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, "") + "/app/promo";
      } catch (e) { /* 落到返回空 */ }
      return "";
    }

    // ── 剪贴板（0.6.9 邀请区「一键复制」）────────────────────────────────────
    /**
     * 复制文本到剪贴板，返回 Promise<boolean>。
     * 优先 Clipboard API；http 非安全上下文 / 旧浏览器里 navigator.clipboard 不存在
     * → 退回隐藏 textarea + document.execCommand("copy")；两种都失败返回 false，
     * 调用方**必须**在按钮旁给出可见提示（不能让用户以为"点了没反应"）。
     */
    function copyText(text) {
      var s = text == null ? "" : String(text);
      if (!s) return Promise.resolve(false);
      var fallback = function () { return Promise.resolve(copyTextLegacy(s)); };
      try {
        if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          return navigator.clipboard.writeText(s).then(function () { return true; }).catch(fallback);
        }
      } catch (e) { /* 落入兜底 */ }
      return fallback();
    }
    /** 兜底复制：隐藏 textarea + execCommand（同步；不可用/被拒绝时返回 false）。 */
    function copyTextLegacy(s) {
      var ta = null;
      try {
        ta = document.createElement("textarea");
        ta.value = s;
        ta.setAttribute("readonly", "readonly");
        ta.style.position = "fixed";
        ta.style.top = "-1000px";
        ta.style.left = "-1000px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        try { ta.select(); } catch (e) { /* 某些环境无 select */ }
        return !!(document.execCommand && document.execCommand("copy"));
      } catch (e) {
        return false;
      } finally {
        try { if (ta && ta.parentNode && ta.parentNode.removeChild) ta.parentNode.removeChild(ta); } catch (e) { /* 忽略 */ }
      }
    }
    /** 毫秒 → 人话时长（"12 秒" / "1 分 05 秒" / "1 小时 02 分"）；用于更新「已用时」。 */
    function fmtDuration(ms) {
      var n = Number(ms);
      var s = Math.max(0, Math.round((isFinite(n) ? n : 0) / 1000));
      if (s < 60) return s + " 秒";
      var m = Math.floor(s / 60);
      if (m < 60) return m + " 分 " + (s % 60 < 10 ? "0" : "") + (s % 60) + " 秒";
      return Math.floor(m / 60) + " 小时 " + (m % 60 < 10 ? "0" : "") + (m % 60) + " 分";
    }
    /** 手机号掩码（邀请记录里的新用户手机号：面板只展示掩码，完整号码留在服务端）。 */
    function maskPhoneLike(v) {
      var s = String(v == null ? "" : v).trim();
      if (!s) return "";
      if (/^\d{11}$/.test(s)) return s.slice(0, 3) + "****" + s.slice(7);
      if (/^\d{7,}$/.test(s)) return s.slice(0, 3) + "****" + s.slice(-2);
      return s;
    }

    /** 一次性访问密钥 / 已授权设备列表的自动重试状态（放在组件外：不随渲染重建）。 */
    var akeyRetry = { timer: null, attempt: 0 };
    var devRetry = { timer: null, attempt: 0 };
    // 请求在途标记同样放组件外：组件内 state 闭包会在定时器/轮询回调里过期，
    // 导致 busy 护栏失效（重复请求）或误拦（该重试却跳过）。
    var akeyInFlight = { v: false };
    var devInFlight = { v: false };
    /** 连接阶段轮询的在途标记（同上：必须放组件外，否则闭包过期会重复请求）。 */
    var connInFlight = { v: false };
    /** 最近一次连接阶段（供自调度定时器决定快/慢轮询节奏，避免依赖渲染闭包）。 */
    var connPhaseRef = { v: "" };
    /**
     * 连接阶段轮询的**连续失败**计数（0.6.7 新增）。
     * 背景（用户实测）：轮询失败原来被 `.catch` 静默吞掉，而 node 半一旦 500
     * （Windows 上 `process.getuid is not a function`），面板就永久停在「查询中…」转圈，
     * 用户完全看不出发生了什么。现在连续失败到阈值就把失败原因摆到连接卡上。
     */
    var connFailRef = { v: 0 };
    var CONN_FAIL_VISIBLE = 3; // ≈ 2.5s × 3：既要够快让用户看见，又要避免一次抖动就报红
    /**
     * 「连接偏慢」的本地观察起点（0 = 不慢）——用于在用户干等时给出「转化 or 拉新」双路块。
     * 只用既有 /dsh-remote/bridge-status 下发字段 + 本地计时，**不新增也不假设后端字段**；
     * 观察不到就永远不显示（宁可不出现，也不误报）。
     */
    var slowConnTrack = { since: 0 };
    var SLOW_CONNECT_HINT_MS = 90000; // 非 online 阶段持续 90s 才认为「明显偏慢」
    /**
     * 【0.7.10】「此刻能不能扫码」—— 设备连上即出二维码，反过来也成立：**没连上就先别出**。
     *
     * 生产证据（2026-11 复盘，B 段 100 人）：面板反复取一次性密钥（中位 4 次、最高 205 次），
     * 而本机 bridge 从未在中继注册。也就是说：**二维码一直在签发，但它注定进不去** ——
     * 用户扫了没反应/被拒，于是刷新页面、再点一次，每刷一次又签一把新密钥，人却被耗在一条不通的路上。
     * 单看面板完全看不出差别：密钥接口走的是账号 API，不依赖 bridge 是否注册。
     *
     * 判据只做「确定」的一档，绝不猜：
     *   · 旧 node 半没有 connect / 还没拿到首次轮询结果 → 判断不了 → **维持原行为**（true，向后兼容）；
     *   · 有 phase 且是 online → true（设备已注册到中继，此刻链接确实可用）；
     *   · 其它 phase（no_runtime/installing/starting/connecting/error…）→ false（先别出二维码）。
     */
    function canShowAccessKey(connInfo) {
      if (!connInfo || !connInfo.phase) return true;
      return connInfo.phase === "online";
    }
    /**
     * 【0.7.10】连接失败分档：把 node 半既有字段归到 10 类「人话原因 + 该做什么」。
     *
     * 为什么要在面板侧再做一层：node 半下发的 error.code/detail 已经很详细（那是给诊断用的），
     * 但**非技术用户读不出「下一步该点哪」**。生产里 win32 占 install_failed 95.9%，失败原因
     * 集中在端口占用 / 权限 / PATH(npx) / Node 缺失 / dsh web 没起（上游不通）/ 设备被锁这几类，
     * 每一类的正确动作不同（重装修复 vs 启动 dsh web vs 升级/解绑）。
     *
     * 输入只用**既有**字段（error.code、error.message、detail、upstreamReachable、upstreamError、locked），
     * 不新增接口、不改契约：字段缺失时逐项跳过，最终落到 unknown 桶 —— 给通用说明，**不编造原因**。
     * @returns {{bucket:string,title:string,hint:string,repair:boolean,retry:boolean}|null}
     */
    function classifyConnectFailure(ci) {
      if (!ci) return null;
      var code = String((ci.error && ci.error.code) || "");
      // node 半 0.7.10+ 直接下发归因码（与匿名遥测同一套枚举）——比正则猜文案准得多；
      // 旧 host 没有 failCode → 下面继续按 error.message/detail 文本判断（特性检测，非硬依赖）。
      var fc = String(ci.failCode || "");
      var text = [
        (ci.error && ci.error.message) || "",
        ci.detail || "",
        ci.upstreamError || ""
      ].join("\n");
      // ① 设备额度锁定：不是故障，出路是升级 / 解绑（由锁定态专用 UI 处理，这里只给分类）
      if (code === "device_locked" || ci.locked) {
        return {
          bucket: "locked",
          title: "本机已被锁定（当前套餐的设备额度已满）",
          hint: "不用重装：升级 Pro Max、或到手机端「管理电脑」解绑不用的设备，会自动解锁。",
          repair: false, retry: false
        };
      }
      // ② dsh web 没起 / 端口不对（上游不可达）—— 重装 bridge 也没用，要先让 dsh web 起来
      if (ci.upstreamReachable === false ||
          /econnrefused|连接被拒绝|上游.{0,6}(不通|失败)|dsh\s*web.{0,8}(没|未).{0,4}(运行|启动)/i.test(text)) {
        return {
          bucket: "upstream",
          title: "找不到这台电脑上的 dsh web（上游端口）",
          hint: "① 确认 dsh web 正开着；② 点「一键修复」重装运行环境（会自动重新发现端口）；"
            + "③ 仍不行：启动 dsh web 前设环境变量 DSH_BRIDGE_UPSTREAM=http://127.0.0.1:<端口>。",
          repair: true, retry: true
        };
      }
      // ③ 绑定设备硬上限：出路在手机端解绑，不是重装
      if (code === "device_bind_cap" || fc === "bind_device_limit" || /device_bind_cap|绑定设备数达到上限/.test(text)) {
        return {
          bucket: "bind_cap",
          title: "已绑定的设备数到上限了",
          hint: "到手机端「管理电脑」解绑不用的设备即可，本机会自动恢复（无需重启）。",
          repair: false, retry: true
        };
      }
      // ③' 归因码优先（node 半 0.7.10+）：与匿名遥测同一套枚举，比正则猜文案准。
      //     命中即返回；旧 host 的 fc 为空串 → 直接落到下面的文本判断（向后兼容）。
      var BY_FAIL_CODE = {
        node_missing: "node", node_too_old: "node",
        npx_cmd_unavailable: "path",
        npm_eacces: "permission",
        npm_unreachable: "network", registry_timeout: "network",
        // 端口占用在归因码里没有独立枚举（白名单冻结）：仍然靠文本判断（见 ④）
        bind_conflict: "bind_cap"
      };
      var fcBucket = BY_FAIL_CODE[fc];
      if (fcBucket === "node") {
        return {
          bucket: "node",
          title: "本机没有 Node.js，或版本太低",
          hint: "装好 Node.js 20 或更高版本（nodejs.org）后点「一键修复」；装完建议重开一次 DeepSeek Harness。",
          repair: true, retry: true
        };
      }
      if (fcBucket === "path") {
        return {
          bucket: "path",
          title: "本机找不到安装命令（npx / PATH）",
          hint: "点「一键修复」会按绝对路径重试；若仍失败：重开一次 DeepSeek Harness（或终端）让 PATH 生效，再点一次。",
          repair: true, retry: true
        };
      }
      if (fcBucket === "permission") {
        return {
          bucket: "permission",
          title: "没有写入权限（装不进运行目录）",
          hint: "点「一键修复」重装到可写目录；若装了安全软件（如杀毒/EDR），请允许 dsh-remote-web 写入用户目录后重试。",
          repair: true, retry: true
        };
      }
      if (fcBucket === "network") {
        return {
          bucket: "network",
          title: "网络或软件源连不上",
          hint: "检查代理 / 防火墙后点「一键修复」（会自动换源重试）；公司网络可先连手机热点试一次。",
          repair: true, retry: true
        };
      }
      if (fcBucket === "bind_cap") {
        return {
          bucket: "bind_cap",
          title: "已绑定的设备数到上限了",
          hint: "到手机端「管理电脑」解绑不用的设备即可，本机会自动恢复（无需重启）。",
          repair: false, retry: true
        };
      }
      // ④ 端口被占用
      if (/eaddrinuse|address already in use|端口.{0,8}(占用|冲突|被占)/i.test(text)) {
        return {
          bucket: "port",
          title: "端口被别的程序占用了",
          hint: "点「一键修复」会重新安装并自动换一个可用端口；仍冲突可重启电脑后再试。",
          repair: true, retry: true
        };
      }
      // ⑤ 权限不足（只读目录 / 沙箱拦截）
      if (/eacces|eperm|permission denied|权限不足|只读文件系统|read-only file system/i.test(text)) {
        return {
          bucket: "permission",
          title: "没有写入权限（装不进运行目录）",
          hint: "点「一键修复」重装到可写目录；若装了安全软件（如杀毒/EDR），请允许 dsh-remote-web 写入用户目录后重试。",
          repair: true, retry: true
        };
      }
      // ⑥ Node.js 缺失 / 版本过低（放在 PATH 之前：「'node' 不是内部或外部命令」要归到 Node 缺失，
      //    而不是泛泛的 PATH 问题 —— 两者的修复动作不同：装 Node vs 修 PATH）
      if (/node_missing|node_too_old|找不到\s*node|node\.js.{0,8}(未安装|缺失|版本过低)|需要\s*node\s*20|['"]?node['"]?\s*(不是内部|not recognized)|spawn\s+node/i.test(text)) {
        return {
          bucket: "node",
          title: "本机没有 Node.js，或版本太低",
          hint: "装好 Node.js 20 或更高版本（nodejs.org）后点「一键修复」；装完建议重开一次 DeepSeek Harness。",
          repair: true, retry: true
        };
      }
      // ⑦ PATH / npx：Windows 上最常见的「命令都调不起来」
      if (/npx_cmd_unavailable|spawn.{0,8}\.cmd|找不到\s*npx|npx['"]?[^a-z]{0,6}(不可用|没找到|不是内部|not recognized)|不是内部或外部命令/i.test(text)) {
        return {
          bucket: "path",
          title: "本机找不到安装命令（npx / PATH）",
          hint: "点「一键修复」会按绝对路径重试；若仍失败：重开一次 DeepSeek Harness（或终端）让 PATH 生效，再点一次。",
          repair: true, retry: true
        };
      }
      // ⑧ 网络 / 软件源
      if (/npm_unreachable|registry_timeout|enotfound|eai_again|etimedout|连不上软件源|网络.{0,6}(不通|异常)/i.test(text)) {
        return {
          bucket: "network",
          title: "网络或软件源连不上",
          hint: "检查代理 / 防火墙后点「一键修复」（会自动换源重试）；公司网络可先连手机热点试一次。",
          repair: true, retry: true
        };
      }
      // ⑨ 反复拉不起来 / 安装卡住：重装是对的
      if (code === "bridge_wedged" || code === "install_stuck" || code === "launchd_crash" || code === "bind_failed") {
        return {
          bucket: "runtime",
          title: "后台服务的运行环境有问题（反复启动失败）",
          hint: "点「一键修复」重装运行环境；装完会自动启动，不用手动跑命令。",
          repair: true, retry: true
        };
      }
      // ⑩ 兜底：不编原因，给通用可操作项
      return {
        bucket: "unknown",
        title: "连接没有建立起来",
        hint: "点「一键修复」重装运行环境；仍不行点「复制诊断信息」发给我们，里面已经有定位所需的全部信息。",
        repair: true, retry: true
      };
    }
    // ── 事实约定常量（🔒 只写线上真值，一个字都不编）─────────────────────────────
    // 邀请奖励：线上 public-config 下发 invite_rule { n: 1, days: 3 }。
    //   此处只在 public-config 取不到时（旧 node 半 / 请求失败）兜底，
    //   用「与线上一致」的值，避免面板显示 3 位/15 天这种和线上对不上的旧约定。
    //   注意：被邀请人**没有任何额外奖励**（trial_days = 0），所以禁止任何「双方都得」的写法。
    var INVITE_RULE_FALLBACK = { n: 1, days: 3 };
    // ── 套餐约定：**先读线上真形状** ─────────────────────────────────────────
    // 线上实测（GET https://dsh.ruichengai.com:13443/relay-api/api/public-config）：
    //   plans.free    = { max_mbps: 1,  monthly_gb: 1 }
    //   plans.pro     = { max_mbps: 5,  monthly_gb: 20, devices: 1,  monthly_resets: 5 }
    //   plans.pro_max = { max_mbps: 10, monthly_gb: 60, devices: 10, online: 3 }
    //   prices        = { pro: 20, pro_max: 30, ... }   ← 价格在**另一个**顶层字段；plans 里没有价格
    // 所以：带宽读 plans[k].max_mbps、流量读 plans[k].monthly_gb、价格读 prices[k]。
    // ⚠️ 早期版本检测的是 { mbps, gb, price } —— 线上这三个键**都不存在**，
    //    于是特性检测永远不命中、面板一直用常量。现在真形状优先，旧形状只作兼容兜底。
    // PLAN_FACTS 仅在**字段缺失或非法**时兜底（值仍与线上一致：PRO ¥20/月 5 Mbps 20 GB）。
    var PLAN_FACTS = {
      pro: { mbps: 5, gb: 20, price: 20, name: "PRO" },
      pro_max: { mbps: 10, gb: 60, price: 30, name: "Pro Max" }
    };
    /**
     * 取第一个**合法数值**：未定义 / null / 空串 / 非数字 → 跳到下一个候选。
     * 全都没命中 → null（由调用方决定兜底）。
     *
     * 🔒 刻意**不用** `Number(x) > 0 ? x : 兜底`：`monthly_gb: 0`（可能表示「不限流量」）
     *    与 `prices.pro: 0`（免费档）都是**合法值**，`> 0` 会把它们吃掉 ——
     *    这与后端 `|| 3 / || 15` 是同一类 bug（0 被当成「没配」）。
     *    这里只判「缺没缺」，不判「大不大」。
     */
    function firstNum(candidates) {
      for (var i = 0; i < candidates.length; i++) {
        var raw = candidates[i];
        if (raw === undefined || raw === null || raw === "") continue;
        var n = Number(raw);
        if (isFinite(n)) return n;
      }
      return null;
    }
    /**
     * 拉新是否被**显式关闭**：public-config.invite_rule 的 n / days 配成 0（或负数）= 关闭拉新
     * （与 `trial_days = 0 = 关闭` 同一约定）。关闭后所有拉新入口与卡片整体隐藏 ——
     * 既不显示「每 0 位新用户 → 0 天」，也不留一个点进去没内容的入口。
     *
     * 🔒 这里必须**只看原始值**：不能先过 `Number(x) > 0 ? x : 兜底` 那一层，
     * 否则 0 会被兜底值吃掉（后端那个 `|| 3 / || 15` 的 bug 就是这么把关闭态吃成「每 3 人送 15 天」的）。
     *
     * 返回 false（＝按显示处理）的情况：public-config 取不到、invite_rule 缺失、字段缺失或非数字
     * —— 判断不了就别把功能藏掉（向后兼容旧 node 半）。
     */
    function inviteOffFrom(rule) {
      if (!rule || typeof rule !== "object") return false;
      var nRaw = rule.n, dRaw = rule.days;
      var nNum = Number(nRaw), dNum = Number(dRaw);
      var present = function (raw) { return raw !== undefined && raw !== null && raw !== ""; };
      var nOff = present(nRaw) && isFinite(nNum) && nNum <= 0;
      var dOff = present(dRaw) && isFinite(dNum) && dNum <= 0;
      return !!(nOff || dOff);
    }
    /** 连接阶段轮询节奏：未连通时 2.5s（自动推进），已连接后退避到 15s；页面隐藏时完全停下。 */
    var CONN_POLL_FAST_MS = 2500;
    var CONN_POLL_SLOW_MS = 15000;
    function cancelAkeyRetry() { clearLater(akeyRetry.timer); akeyRetry.timer = null; }
    function cancelDevRetry() { clearLater(devRetry.timer); devRetry.timer = null; }

    /** 一次性访问 url → 升级/续费页 url（带同一 auth，进入后即登录态到 /app/promo）。 */
    function promoUrlOf(u) {
      var s = String(u || "");
      if (/\/app\/\?auth=/i.test(s)) return s.replace(/\/app\/\?auth=/i, "/app/promo?auth=");
      try {
        var m = /auth=([^&#]+)/.exec(s);
        var origin = s.split("/app")[0];
        if (m && origin) return origin + "/app/promo?auth=" + m[1];
      } catch (e) { /* fallthrough */ }
      return s;
    }

    // ── 用户反馈模块：本地状态（thread 令牌 / 弹窗节流） ───────────────────
    // 「我的反馈」双数据源：本地 dsh-feedback-threads(thread_token 凭据,匿名/本机未同步行)
    // + 服务端 /api/feedback/mine(登录态账号历史,见 FeedbackCard loadMine/fbRows,合并去重展示)。
    var FB_THREADS_KEY = "dsh-feedback-threads";
    var FB_POPUP_KEY = "dsh-feedback-popup";
    var FB_POPUP_DELAY_MS = 60 * 60 * 1000;   // 安装/体验后至少 1 小时才弹窗(只弹一次)
    // 评价去重(2026-09):弹窗状态按「账号(掩码手机号)或设备」分作用域 —— 换账号/换机不重复打扰;
    // 服务端另有 user_id/device_id 409 already_rated 兜底(同一账号/设备只收集一次 rating)。
    var fbPopScope = "anon";
    function setFbPopScope(scope) { fbPopScope = String(scope || "anon"); }
    var FB_CATEGORIES = [
      { value: "feature", label: "功能类" },
      { value: "bug", label: "Bug 类" },
      { value: "requirement", label: "需求类" },
      { value: "other", label: "其他" },
    ];
    var FB_STATUS_LABEL = { open: "待处理", processing: "处理中", done: "已解决" };

    function fbLoadThreads() {
      try { return JSON.parse(localStorage.getItem(FB_THREADS_KEY) || "[]"); } catch (e) { return []; }
    }
    function fbSaveThreads(list) {
      try { localStorage.setItem(FB_THREADS_KEY, JSON.stringify(list.slice(-20))); } catch (e) {}
    }
    function fbRememberThread(id, token) {
      var list = fbLoadThreads().filter(function (t) { return t.id !== id; });
      list.push({ id: id, token: token, at: Date.now() });
      fbSaveThreads(list);
    }
    /** 清除本地保存的用户反馈线程凭据（thread_token 只存于此，见 FB_THREADS_KEY）。
     * 退出登录 / 切换连接账号时调用：反馈历史保留在服务端（按账号校验），
     * 账号身份变化后本机不再持有旧线程的访问凭据。 */
    function fbClearThreads() {
      try { localStorage.removeItem(FB_THREADS_KEY); } catch (e) {}
    }
    function fbPopState() {
      try { return JSON.parse(localStorage.getItem(FB_POPUP_KEY + ":" + fbPopScope) || "null"); } catch (e) { return null; }
    }
    function fbSavePopState(s) {
      try { localStorage.setItem(FB_POPUP_KEY + ":" + fbPopScope, JSON.stringify(s)); } catch (e) {}
    }
    /** 作用域清理:旧版无作用域键也一并视为已完成,避免老用户再次被打扰。 */
    function fbClearPopScope(scopes) {
      try {
        localStorage.removeItem(FB_POPUP_KEY); // 兼容旧键(无后缀)
        if (Array.isArray(scopes)) scopes.forEach(function (sc) { localStorage.removeItem(FB_POPUP_KEY + ":" + sc); });
      } catch (e) {}
    }

    /** 同源反馈代理调用（浏览器 → /dsh-remote/feedback/* → 独立反馈服务）。 */
    function fbApi(path, options) {
      var opts = Object.assign({}, options || {});
      var headers = Object.assign({}, opts.headers || {});
      if (opts.token) headers.authorization = "Bearer " + opts.token;
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      return api("/dsh-remote/feedback/api" + path, Object.assign({}, opts, { headers: headers }));
    }

    function fbStatusBadge(status) {
      return h("span", { className: "dru-fb-badge dru-fb-badge-" + (status || "open") },
        FB_STATUS_LABEL[status] || status || "待处理");
    }

    /** 面板内的“用户反馈”卡片（提交 + 我的反馈 双 tab）。
     * 匿名（自建/未登录）不要求任何验证码：仅填写内容即可提交，
     * 服务端只记录 IP / 浏览器标识，防刷由服务端限流兜底。 */
    function FeedbackCard(props) {
      var cfgArr = useState(null); var cfg = cfgArr[0]; var setCfg = cfgArr[1];
      var fbAuthArr = useState("anonymous"); var fbAuth = fbAuthArr[0]; var setFbAuth = fbAuthArr[1];
      var tabArr = useState("submit"); var tab = tabArr[0]; var setTab = tabArr[1];
      var catArr = useState("bug"); var cat = catArr[0]; var setCat = catArr[1];
      var titleArr = useState(""); var fbTitle = titleArr[0]; var setFbTitle = titleArr[1];
      var contentArr = useState(""); var fbContent = contentArr[0]; var setFbContent = contentArr[1];
      var contactArr = useState(""); var contact = contactArr[0]; var setContact = contactArr[1];
      var threadsArr = useState(fbLoadThreads()); var threads = threadsArr[0]; var setThreads = threadsArr[1];
      var openIdArr = useState(""); var openId = openIdArr[0]; var setOpenId = openIdArr[1];
      var threadDataArr = useState(null); var threadData = threadDataArr[0]; var setThreadData = threadDataArr[1];
      var busyArr = useState(""); var busy = busyArr[0]; var setBusy = busyArr[1];
      var msgArr = useState(null); var fbMsg = msgArr[0]; var setFbMsg = msgArr[1];
      // 账号历史（服务端 /feedback/mine 聚合列表）：null=未加载；登录态(SaaS 账号已配)打开「我的反馈」时拉取
      var mineListArr = useState(null); var mineList = mineListArr[0]; var setMineList = mineListArr[1];
      var mineErrArr = useState(false); var mineErr = mineErrArr[0]; var setMineErr = mineErrArr[1];
      var mineBusyArr = useState(false); var mineBusy = mineBusyArr[0]; var setMineBusy = mineBusyArr[1];
      // 💬 交流群:反馈页底部展示「加入交流群」二维码(与设置面板共用同一份缓存)
      var commArr = useState(communityCache.data); var comm = commArr[0]; var setComm = commArr[1];

      function setMsg(kind, text) { setFbMsg({ kind: kind, text: text }); }

      // 登录态(SaaS 且账号已配)→ 打开「我的反馈」拉账号历史(/mine 需要 JWT,节点半在登录态自动附加);
      // 自建/未登录(cfg.phone 为空)→ 仍走本地 thread_token,不发 /mine。
      var fbAccount = !!(cfg && cfg.phone && fbAuth === "account");

      useEffect(function () {
        var alive = true;
        loadCommunity().then(function (d) { if (alive) setComm(d); });
        return function () { alive = false; };
      }, []);

      var loadCfg = useCallback(function () {
        api("/dsh-remote/feedback-config").then(function (b) {
          setCfg(b);
          // 登录态（节点半自动附加 JWT）→ 提交自动带上账号身份；
          // 匿名（自建/未登录）→ 不要求任何验证码，服务端只记录 IP / 浏览器标识。
          setFbAuth(b.auth === "account" ? "account" : "anonymous");
          if (!b.reachable) setMsg("warn", "反馈服务未连接，请检查网络或 feedback_url 配置");
        }).catch(function (e) { setCfg({ reachable: false }); setMsg("warn", "反馈服务未连接：" + e.message); });
      }, []);

      /** 服务端账号历史行（mine 列表含该 id）→ 单条打开/回复走服务端(节点半自动附 JWT),无需本地 thread_token。 */
      function fbRowIsAccount(id) {
        return !!(mineList && mineList.some(function (x) { return x.id === id; }));
      }

      function loadThread(id) {
        var t = threads.filter(function (x) { return x.id === id; })[0];
        // 账号历史行:不带 thread_token(登录态由节点半自动附账号 JWT,服务端按账号归属放行);
        // 匿名/纯本地行:仍按原 thread_token 逻辑(带本地凭据访问)。
        var accountRow = fbRowIsAccount(id);
        if (!accountRow && !t) return;
        setBusy("thread:" + id);
        fbApi("/feedback/" + id, accountRow ? {} : { token: t.token }).then(function (b) {
          setThreadData(b.feedback);
        }).catch(function (e) {
          if (e && e.status === 401) setMsg("err", "登录已过期，请退出后重新登录后再查看该反馈");
          else setMsg("err", "加载反馈详情失败：" + (e && e.message));
        }).finally(function () { setBusy(""); });
      }

      /** 登录态拉取账号历史(/feedback/mine,翻页参数可用;节点半在登录态自动附 JWT)。 */
      function loadMine() {
        if (!fbAccount) return;
        setMineBusy(true); setMineErr(false);
        fbApi("/feedback/mine?page=1&page_size=20").then(function (b) {
          setMineList((b && b.items) || []);
        }).catch(function (e) {
          setMineErr(true);
          var eb = e && e.body && e.body.error;
          setMsg("err", e && e.status === 401
            ? "账号登录已过期，请退出后重新登录，再查看账号全部历史"
            : "账号历史拉取失败：" + ((eb && eb.message) || (e && e.message)) + "（本机记录仍可查看）");
        }).finally(function () { setMineBusy(false); });
      }

      /** 合并展示列表：账号历史(服务端 mine,新→旧)在前；本机 thread_token 行去重后保留
       *  （匿名/本机新增但服务端未聚合的行仍可见,打开继续走本地凭据）。 */
      function fbRows() {
        var out = [];
        var seen = {};
        (mineList || []).forEach(function (it) {
          seen[it.id] = true;
          out.push({
            id: it.id, acct: true,
            status: it.status || "", category: it.category || "", title: it.title || "",
            created_at: it.created_at || 0, reply_count: it.reply_count || 0,
          });
        });
        threads.slice().reverse().forEach(function (t) {
          if (seen[t.id]) return;
          seen[t.id] = true;
          out.push({ id: t.id, acct: false, status: "", category: "", title: "", created_at: 0, reply_count: 0 });
        });
        return out;
      }

      useEffect(function () { loadCfg(); }, [loadCfg]);
      // 登录态打开「我的反馈」→ 拉账号历史;仅在未加载且非错误态自动触发(失败后点 tab 重试,不无限重试)
      useEffect(function () {
        if (tab === "mine" && fbAccount && mineList === null && !mineErr && !mineBusy) loadMine();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [tab, fbAccount, mineList === null, mineErr, mineBusy]);

      var doSubmit = function () {
        if (!fbContent.trim()) { setMsg("err", "请填写反馈内容"); return; }
        if (fbContent.length > 2000) { setMsg("err", "内容不能超过 2000 字"); return; }
        setBusy("submit");
        var payload = {
          kind: "feedback",
          category: cat,
          title: fbTitle.trim(),
          content: fbContent.trim(),
          contact: contact.trim() || ((cfg && cfg.phone && cfg.phone.indexOf("*") === -1) ? cfg.phone : ""),
        };
        fbApi("/feedback", { method: "POST", body: JSON.stringify(payload) })
          .then(function (b) {
            fbRememberThread(b.feedback.id, b.thread_token);
            setThreads(fbLoadThreads());
            if (fbAccount) setMineList(null); // 账号态提交成功 → 回「我的反馈」时重新拉取(含本条)
            setFbTitle(""); setFbContent(""); setContact("");
            setMsg("ok", "✅ 反馈已提交，可在「我的反馈」查看回复");
            setTab("mine");
          })
          .catch(function (e) {
            var errBody = e.body && e.body.error;
            if (errBody && errBody.code === "rate_limited") setMsg("err", "今天提交次数已达上限，请明天再试");
            else setMsg("err", "提交失败：" + (errBody && errBody.message ? errBody.message : e.message));
          })
          .finally(function () { setBusy(""); });
      };

      var doReply = function (id) {
        var input = document.getElementById("dru-fb-reply-" + id);
        var text = input ? input.value.trim() : "";
        if (!text) { setMsg("err", "请填写回复内容"); return; }
        var t = threads.filter(function (x) { return x.id === id; })[0];
        var accountRow = fbRowIsAccount(id);
        // 账号历史行:服务端回复(节点半自动附 JWT,无需本地 thread_token);本地/匿名行:带 thread_token 回复
        var replyOpts = { method: "POST", body: JSON.stringify({ content: text }) };
        if (!accountRow) {
          if (!t) return;
          replyOpts.token = t.token;
        }
        setBusy("reply:" + id);
        fbApi("/feedback/" + id + "/replies", replyOpts)
          .then(function () {
            if (input) input.value = "";
            loadThread(id);
            setMsg("ok", "✅ 已回复");
          })
          .catch(function (e) {
            var errBody = e.body && e.body.error;
            if (e && e.status === 401) setMsg("err", "登录已过期，请重新登录后再回复");
            else if (errBody && errBody.code === "rate_limited") setMsg("err", "今天回复次数已达上限，请明天再试");
            else setMsg("err", "回复失败：" + (errBody && errBody.message ? errBody.message : e.message));
          })
          .finally(function () { setBusy(""); });
      };

      var openThread = function (id) {
        setOpenId(id === openId ? "" : id);
        setThreadData(null);
        if (id !== openId) loadThread(id);
      };

      /** 「我的反馈」tab 内容：账号历史行直接用服务端字段渲染(状态/类别/标题/时间/回复数)，
       *  并保留本机未同步的 thread_token 行；单条展开/回复由 loadThread/doReply 分流。 */
      function renderMine() {
        var rows = fbRows();
        if (rows.length === 0) {
          var emptyText = fbAccount
            ? (mineBusy ? "正在加载账号历史…" : (mineErr ? "账号历史加载失败，点上方「我的反馈」tab 重试" : "暂无反馈，提交第一条？"))
            : "还没有提交过反馈。" + (cfg && cfg.reachable === false ? "（反馈服务未连接）" : "登录手机号账号后，可在任意设备查看账号全部历史。");
          return h("div", null,
            h("div", { className: "dru-fb-empty" }, emptyText),
            fbMsg && h("div", { className: "dru-msg dru-msg-" + fbMsg.kind }, fbMsg.text)
          );
        }
        return h("div", null,
          rows.map(function (r) {
            var open = openId === r.id;
            var td = open ? threadData : null;
            var st = td ? td.status : r.status;
            var cat = td ? td.category : r.category;
            var titleTxt = td ? (td.title || "") : r.title;
            var ts = td ? td.created_at : r.created_at;
            var catLbl = (function () {
              var c = FB_CATEGORIES.filter(function (x) { return x.value === cat; })[0];
              return c ? c.label : (cat || "反馈");
            })();
            return h("div", { key: r.id, className: "dru-fb-item" },
              h("div", { className: "dru-fb-item-head" },
                fbStatusBadge(st || "open"),
                h("span", { className: "dru-fb-cat" }, catLbl),
                h("span", { className: "dru-fb-item-title" }, titleTxt || ("反馈 #" + r.id.slice(-6))),
                h("span", { className: "dru-fb-item-time" },
                  (ts ? new Date(ts).toLocaleString() : "") +
                  (r.acct && !open && r.reply_count > 0 ? " · " + r.reply_count + " 条回复" : ""))
              ),
              open && td
                ? h("div", null,
                    h("div", { className: "dru-fb-item-content" }, td.content),
                    td.replies.map(function (reply) {
                      return h("div", { key: reply.id, className: "dru-fb-reply" },
                        h("div", { className: "dru-fb-reply-row" },
                          h("span", { className: "dru-fb-reply-who" + (reply.author === "user" ? " user" : "") }, reply.author === "admin" ? "管理员回复" : "我"),
                          h("span", { className: "dru-fb-reply-text" }, reply.content)
                        ),
                        h("div", { className: "dru-fb-item-time" }, new Date(reply.created_at).toLocaleString())
                      );
                    }),
                    h("div", { className: "dru-fb-reply" },
                      h("textarea", { id: "dru-fb-reply-" + r.id, className: "dru-fb-reply-input", placeholder: "回复管理员…", maxLength: 2000 }),
                      h("div", { style: { textAlign: "right", marginTop: 6 } },
                        h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "", onClick: function () { doReply(r.id); } }, busy === "reply:" + r.id ? "发送中…" : "回复")
                      )
                    ),
                    h("div", { className: "dru-fb-item-time", style: { textAlign: "right", marginTop: 8 } },
                      h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { padding: "2px 10px", fontSize: 12 }, disabled: busy !== "", onClick: function () { loadThread(r.id); } }, "↻ 刷新"),
                      " ",
                      h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { padding: "2px 10px", fontSize: 12 }, onClick: function () { setOpenId(""); setThreadData(null); } }, "收起")
                    )
                  )
                : h("div", { className: "dru-fb-item-time", style: { textAlign: "right" } },
                    h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { padding: "2px 10px", fontSize: 12 }, disabled: busy !== "", onClick: function () { openThread(r.id); } }, open ? "收起" : "查看 / 回复"))
            );
          }),
          mineBusy ? h("div", { className: "dru-hint", style: { marginTop: 6 } }, "账号历史同步中…") : null,
          fbMsg && h("div", { className: "dru-msg dru-msg-" + fbMsg.kind }, fbMsg.text)
        );
      }

      var mineRows = fbRows(); // 「我的反馈」展示行数：账号历史 + 本机未同步线程（合并去重后）
      return h("div", { className: "dru-card" },
        h("h3", null, "💬 用户反馈"),
        h("div", { className: "dru-fb-tabs" },
          h("div", { className: "dru-fb-tab" + (tab === "submit" ? " active" : ""), onClick: function () { setTab("submit"); setFbMsg(null); } }, "提交反馈"),
          h("div", { className: "dru-fb-tab" + (tab === "mine" ? " active" : ""), onClick: function () {
            setTab("mine"); setFbMsg(null); setThreads(fbLoadThreads());
            // 登录态(账号已配)打开「我的反馈」→ 拉取账号历史(合并展示,换设备/重装也能看到)
            if (fbAccount && mineList === null) loadMine();
          } }, "我的反馈" + (mineRows.length ? "(" + mineRows.length + ")" : ""))
        ),
        tab === "submit"
          ? h("div", null,
              h("div", { className: "dru-field" },
                h("label", null, "类别"),
                h("select", { className: "dru-fb-select", value: cat, onChange: function (e) { setCat(e.target.value); } },
                  FB_CATEGORIES.map(function (c) { return h("option", { key: c.value, value: c.value }, c.label); }))
              ),
              h("div", { className: "dru-field" },
                h("label", null, "标题（可选）"),
                h("input", { className: "dru-input", type: "text", value: fbTitle, maxLength: 120, placeholder: "一句话描述", onChange: function (e) { setFbTitle(e.target.value); } })
              ),
              h("div", { className: "dru-field" },
                h("label", null, "内容"),
                h("textarea", { className: "dru-fb-textarea", value: fbContent, maxLength: 2000, placeholder: "请描述遇到的问题或功能想法…", onChange: function (e) { setFbContent(e.target.value); } })
              ),
              h("div", { className: "dru-field" },
                h("label", null, "联系方式（可选）"),
                h("input", { className: "dru-input", type: "text", value: contact, maxLength: 120, placeholder: cfg && cfg.phone ? "已登录手机号：" + cfg.phone : "邮箱/手机号，便于我们跟进", onChange: function (e) { setContact(e.target.value); } })
              ),
              h("div", { className: "dru-hint", style: { marginBottom: 10 } },
                fbAuth === "account"
                  ? "已登录账号，提交反馈会带上你的身份信息。"
                  : "匿名反馈：无需输入任何验证码，上报仅记录 IP 与浏览器标识。"),
              h("button", { type: "button", className: "dru-btn dru-btn-primary", style: { width: "100%" }, disabled: busy !== "", onClick: doSubmit }, busy === "submit" ? "提交中…" : "提交反馈"),
              fbMsg && h("div", { className: "dru-msg dru-msg-" + fbMsg.kind }, fbMsg.text)
            )
          : renderMine(),
        // 反馈页底部:企微交流群二维码(后台上传后出现;未配置不展示)
        comm && comm.qrcode
          ? h("div", { className: "dru-fb-community" },
              h("div", { className: "dru-fb-community-title" }, "💬 加入企微交流群"),
              h("div", { className: "dru-hint", style: { marginBottom: 8 } }, "扫码入群：安装答疑 / 使用技巧 / 版本更新 / 问题反馈"),
              h("img", { className: "dru-community-qr", src: comm.qrcode, alt: "企微交流群二维码" }),
              comm.wechat ? h("div", { className: "dru-hint", style: { marginTop: 8 } }, "二维码失效或群满，可加客服微信：" + comm.wechat) : null)
          : null
      );
    }

    // ── 满意度弹窗（安装体验约 10 分钟后弹出） ──────────────────────────────

    /** 模块级弹窗开关（与面板独立）。 */
    var popupOpen = false;
    var popupListeners = new Set();
    function setPopupOpen(v) { popupOpen = !!v; popupListeners.forEach(function (l) { l(); }); }
    function subscribePopup(cb) { popupListeners.add(cb); return function () { popupListeners.delete(cb); }; }
    function usePopupOpen() { return useSyncExternalStore(subscribePopup, function () { return popupOpen; }); }

    /** 首次安装时间戳（首次观察到 bridge 运行时记下，便于“先用满 1 小时再评价”）。 */
    var fbFirstSeenAt = null;
    function fbEnsureFirstSeen() {
      var s = fbPopState();
      if (s && s.state === "pending" && s.firstSeen) { fbFirstSeenAt = s.firstSeen; return; }
      if (fbFirstSeenAt) return;
      fbFirstSeenAt = Date.now();
      fbSavePopState({ state: "pending", firstSeen: fbFirstSeenAt, nextAt: s && s.nextAt ? s.nextAt : 0 });
    }
    /** 弹窗触发检查：到点且未完成/未推迟。 */
    function fbMaybeOpenPopup() {
      var s = fbPopState();
      if (!s || s.state !== "pending" || popupOpen) return;
      if (!fbFirstSeenAt) return;
      if (Date.now() - fbFirstSeenAt < FB_POPUP_DELAY_MS) return;
      if (s.nextAt && Date.now() < s.nextAt) return;
      setPopupOpen(true);
    }
    function fbPopupLater() {
      // 只弹一次：关闭即视为本轮安装的评价流程结束，不再自动重复弹出
      fbSavePopState({ state: "done", firstSeen: fbFirstSeenAt || Date.now(), nextAt: 0 });
      setPopupOpen(false);
    }
    function fbPopupDone() {
      fbSavePopState({ state: "done", firstSeen: fbFirstSeenAt || Date.now(), nextAt: 0 });
      setPopupOpen(false);
    }

    function FeedbackPopup() {
      // 🎨 主题：弹窗是 shell.overlay 下的独立根（不在 .dru-settings-section 里），
      // 同样要拿一份 data-dru-theme 才有深色令牌；放在 useState 之前不扰动 hook 序号。
      var theme = useSyncExternalStore(themeSubscribe, themeGet);
      var open = usePopupOpen();
      var stepArr = useState("rate"); var step = stepArr[0]; var setStep = stepArr[1];
      var ratingArr = useState(null); var rating = ratingArr[0]; var setRating = ratingArr[1];
      var noteArr = useState(""); var note = noteArr[0]; var setNote = noteArr[1];
      var recommendArr = useState(null); var recommend = recommendArr[0]; var setRecommend = recommendArr[1];
      var busyArr = useState(""); var busy = busyArr[0]; var setBusy = busyArr[1];
      var msgArr = useState(null); var message = msgArr[0]; var setMessage = msgArr[1];
      var fbAuthArr = useState("anonymous"); var fbAuth = fbAuthArr[0]; var setFbAuth = fbAuthArr[1];
      // 邀请链接（已登录用户推荐成功后展示）
      var inviteArr = useState(null); var popupInvite = inviteArr[0]; var setPopupInvite = inviteArr[1];
      var inviteCopiedArr = useState(false); var inviteCopied = inviteCopiedArr[0]; var setInviteCopied = inviteCopiedArr[1];

      /** 预取邀请信息（已登录且有邀请码时生成专属链接）。 */
      function loadPopupInvite() {
        if (popupInvite) return;
        api("/dsh-remote/account").then(function (b) {
          var acct = (b && b.ok && b.account) ? b.account : null;
          if (!acct || !acct.invite_code) { setPopupInvite({ code: "" }); return; }
          api("/dsh-remote/remote-url").then(function (u) {
            var base = (u && u.remoteUrl) || "https://dsh.ruichengai.com:13443/app/";
            // 特性检测：public-config 里带了 invite_rule 就用服务端数值；没带 → 0 = 不显示具体数字。
            // 🔒 用 firstNum 只判「缺没缺」：`n/days` 配成 0 是合法的「活动关闭」态，
            //    不能被 `> 0` 这样写吃掉再回落成 1/3（后端 `|| 3 / || 15` 的同款坑）。
            var pc = (u && u.publicConfig) || null;
            var raw = (pc && pc.invite_rule) || null;
            var nNum = firstNum([raw && raw.n]);
            var dNum = firstNum([raw && raw.days]);
            setPopupInvite({
              code: acct.invite_code,
              link: base.replace(/\/+$/, "") + "/?invite=" + encodeURIComponent(acct.invite_code),
              n: nNum === null ? 0 : nNum,
              days: dNum === null ? 0 : dNum
            });
          }).catch(function () { setPopupInvite({ code: acct.invite_code }); });
        }).catch(function () { setPopupInvite({ code: "" }); });
      }

      useEffect(function () {
        if (!open) return;
        // 登录态（节点半自动附加 JWT）→ 提交自动带上账号身份；
        // 匿名（自建/未登录）→ 不要求任何验证码，服务端只记录 IP / 浏览器标识。
        api("/dsh-remote/feedback-config").then(function (b) {
          setFbAuth(b.auth === "account" ? "account" : "anonymous");
        }).catch(function () { setFbAuth("anonymous"); });
        // 拉新关闭态探测（public-config 的 invite_rule.n / days = 0 = 关闭）：
        // 只有明确读到「关闭」才记下来 —— 读不到/字段缺失一律不记（判断不了 → 按显示处理）。
        // 命中关闭时复用 popupInvite 这个既有 state 触发重渲染，同时挡住后面的取码/取链接请求。
        api("/dsh-remote/remote-url").then(function (u) {
          var pc = (u && u.publicConfig) || null;
          if (inviteOffFrom(pc && pc.invite_rule)) setPopupInvite({ code: "", link: "", inviteOff: true });
        }).catch(function () {});
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [open]);

      if (!open) return null;

      var doSubmit = function () {
        if (rating === null) { setMessage({ kind: "err", text: "请先选择满意度" }); return; }
        if (step === "rate") { setStep("recommend"); return; }
        setBusy("submit");
        var payload = {
          kind: "rating",
          category: "satisfaction",
          content: note.trim() || (rating >= 4 ? "对远程访问功能满意" : "对远程访问功能不太满意"),
          rating: rating,
          recommend: recommend === true ? 1 : 0,
        };
        fbApi("/feedback", { method: "POST", body: JSON.stringify(payload) })
          .then(function (b) {
            fbRememberThread(b.feedback.id, b.thread_token);
            fbPopupDone();
          })
          .catch(function (e) {
            var errBody = e.body && e.body.error;
            if (errBody && errBody.code === "rate_limited") { fbPopupLater(); setMessage({ kind: "err", text: "今日提交已达上限，明天再来吧" }); }
            else if (errBody && errBody.code === "already_rated") { fbPopupDone(); setMessage({ kind: "ok", text: "你已评价过，感谢支持（同一账号/设备只收集一次）" }); }
            else setMessage({ kind: "err", text: "提交失败：" + ((errBody && errBody.message) || e.message) + "（可稍后再试）" });
          })
          .finally(function () { setBusy(""); });
      };

      return h("div", { className: "dru-popup", "data-dru-theme": theme, onMouseDown: function (e) { if (e.target === e.currentTarget) fbPopupLater(); } },
        h("div", { className: "dru-popup-card", role: "dialog", "aria-label": "用户反馈" },
          h("div", { className: "dru-popup-body" },
            step === "rate"
              ? h("div", null,
                  h("div", { className: "dru-popup-icon" }, "😊"),
                  h("div", { className: "dru-popup-title" }, "您对远程访问功能满意吗？"),
                  h("div", { className: "dru-popup-sub" }, "使用体验已满 1 小时，说说真实感受吧（1 分钟搞定）"),
                  h("div", { className: "dru-popup-rate" },
                    [ [5, "😄", "很满意"], [3, "😐", "一般"], [1, "😞", "不满意"] ].map(function (r) {
                      return h("button", { key: r[0], type: "button", className: rating === r[0] ? "sel" : "", onClick: function () { setRating(r[0]); setMessage(null); } },
                        h("span", null, r[1]), h("span", { className: "lbl" }, r[2]));
                    })
                  ),
                  h("textarea", { className: "dru-popup-textarea", value: note, maxLength: 2000, placeholder: "说说想法或遇到的问题（可选）…", onChange: function (e) { setNote(e.target.value); } }),
                  h("div", { className: "dru-hint", style: { marginTop: 10 } },
                    fbAuth === "account"
                      ? "已登录账号，本次评价会带上你的身份信息。"
                      : "匿名评价：只需填上面内容，无需任何验证码；上报会记录 IP 与浏览器标识。"),
                  message && h("div", { className: "dru-msg dru-msg-" + message.kind }, message.text),
                  h("div", { className: "dru-popup-actions" },
                    h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: busy !== "", onClick: doSubmit }, "下一步")
                  )
                )
              : h("div", null,
                  h("div", { className: "dru-popup-icon" }, "🤝"),
                  h("div", { className: "dru-popup-title" }, "愿意推荐给朋友吗？"),
                  // 拉新关闭态：不承诺任何奖励、不指路邀请页（入口与卡片也一并隐藏）。
                  // 但这一步**整块保留**（否则 recommend 永远为 null，「完成」按钮不出现＝死胡同）。
                  popupInvite && popupInvite.inviteOff
                    ? h("div", { className: "dru-popup-sub" },
                        "（当前没有推荐奖励活动：带新用户换会员时长已暂时关闭，把 App 分享给朋友就好。）")
                    // 交换句式（不能说「双方都得」：被邀请人没有任何额外奖励，trial_days = 0）
                    : h("div", { className: "dru-popup-sub" },
                        popupInvite && popupInvite.n && popupInvite.days
                          ? "带 " + popupInvite.n + " 位新用户 → 你得 " + popupInvite.days + " 天 PRO 会员：对方用你的邀请链接注册新账号 + 在电脑上装好并上线后自动到账。"
                          : "带新用户 → 你得会员时长：对方用你的邀请链接注册新账号 + 在电脑上装好 dsh-remote-web 并上线后自动到账（奖励只发给邀请人）。"),
                  recommend === true
                    ? h("div", { className: "dru-popup-invite" },
                        h("div", null, "🎉 感谢推荐！"),
                        popupInvite && popupInvite.inviteOff
                          ? h("div", { style: { marginTop: 6, fontSize: 12 } }, "当前未开放带新用户换会员时长的活动，暂时不需要邀请链接。")
                          : popupInvite && popupInvite.code && popupInvite.link
                          ? h("div", null,
                              h("div", { className: "dru-url", style: { marginTop: 10, textAlign: "left" } },
                                h("span", null, popupInvite.link),
                                h("button", { type: "button", onClick: function () {
                                  copyText(popupInvite.link).then(function (done) {
                                    setInviteCopied(done);
                                    if (done) later(function () { setInviteCopied(false); }, 2000);
                                  });
                                } }, inviteCopied ? "已复制" : "复制邀请链接")
                              ),
                              h("div", { style: { marginTop: 8, fontSize: 12 } }, "把链接发给一位还没注册过的新用户，对方注册时会自动带上你的邀请码。")
                            )
                          : h("div", { style: { marginTop: 6, fontSize: 12 } },
                              popupInvite && popupInvite.code
                                ? "邀请码 " + popupInvite.code + " 已生成：在设置面板 →「🎁 带新用户，换会员时长」里复制邀请链接。"
                                : "登录手机号账号后，在设置面板 →「🎁 带新用户，换会员时长」里获取专属邀请链接。")
                      )
                    : h("div", null,
                        h("div", { className: "dru-popup-actions" },
                          h("button", { type: "button", className: "dru-btn dru-btn-primary", onClick: function () { setRecommend(true); loadPopupInvite(); } }, "愿意推荐"),
                          h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: function () { setRecommend(false); } }, "暂时不了")
                        ),
                        popupInvite && popupInvite.inviteOff
                          ? null
                          : h("div", { className: "dru-hint", style: { marginTop: 10 } }, "推荐成功可获得你的专属邀请链接（带新用户换会员时长）")
                      ),
                  message && h("div", { className: "dru-msg dru-msg-" + message.kind }, message.text),
                  recommend !== null && h("div", { className: "dru-popup-actions" },
                    h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: busy !== "", onClick: doSubmit }, busy === "submit" ? "提交中…" : "完成")
                  )
                )
          ),
          h("div", { className: "dru-popup-foot" },
            h("button", { type: "button", title: "关闭本轮评价，之后不再自动弹出", onClick: fbPopupLater }, "暂不评价"),
            h("button", { type: "button", onClick: fbPopupDone }, "不再提示")
          )
        )
      );
    }

    // ── 📣 电脑端公告弹窗（shell.overlay 的**第二个**槽位）────────────────────
    //
    // 为什么是 shell.overlay：官方**没有** notice / toast / dialog / modal 服务，也没有宿主→客户端的
    // 通用通知通道（客户端服务全集里没有这一类），`shell.overlay` 是唯一现成的弹窗落点 ——
    // 本插件自己已经用它挂过满意度弹窗（FeedbackPopup），第三方 @max-null/dsh-plugin-center 的
    // WhatsNewDialog 也是"打开弹一次 + 点任意按钮即已读 + 不频繁打扰"的完整先例。
    //
    // 行为（对齐需求与契约）：
    //   · 服务端没给 popup（老后台/运营关掉/once 已记账）→ 直接 return null，什么都不渲染；
    //   · **任意按钮 / 遮罩 / ✕ 都算已读**：先记账（POST /click）+ 写本地防抖 + 关闭，
    //     顺序是"先关后报"—— 上报失败也**不能**把用户困在弹窗里（服务端才是权威，下次会再给）；
    //   · 整段逻辑包 try/catch：客户端插件抛异常 = 整个 web app 起不来（"Failed to load plugins"），
    //     公告这种锦上添花的东西绝没有资格把门关上。
    function AnnouncementPopup() {
      var theme = useSyncExternalStore(themeSubscribe, themeGet);
      // 订阅模块级 store：公告是 apply() 里异步拉回来的，组件必须先挂上、数据到了再渲染。
      useSyncExternalStore(annSubscribe, annSnapshot);
      var closingArr = useState(false); var closing = closingArr[0]; var setClosing = closingArr[1];
      var popup = annState.popup;
      if (!popup) return null;

      /** 关闭 + 记已读。无论上报成功与否都关闭（绝不因为网络问题把用户留在弹窗里）。 */
      var dismiss = function () {
        if (closing) return;
        setClosing(true);
        try { annPopRemember(popup.id); } catch (e) { /* 忽略 */ }
        try { annReportClick(popup.id); } catch (e) { /* 忽略 */ }
        try { annMarkReadLocal(popup.id); } catch (e) { /* 忽略 */ }
        try { annState.popup = null; } catch (e) { /* 忽略 */ }
        setClosing(false);
        annEmit();
      };

      return h("div", {
        className: "dru-popup",
        "data-dru-theme": theme,
        // 点遮罩 = 已读（与 FeedbackPopup 同一交互；用户"看过并关掉"就是最诚实的已读信号）
        onMouseDown: function (e) { if (e.target === e.currentTarget) dismiss(); },
      },
        h("div", { className: "dru-popup-card", role: "dialog", "aria-modal": "true", "aria-label": "公告", style: { position: "relative" } },
          // ✕ 也是"已读"：三个入口（✕ / 遮罩 / 底部按钮）必须走**同一个** dismiss，
          // 任何一个漏了都会造成"我明明看到了，后台却显示没看过"。
          h("button", {
            type: "button",
            className: "dru-popup-x",
            "aria-label": "关闭公告（记为已读）",
            title: "关闭并记为已读",
            onClick: dismiss,
          }, "✕"),
          h("div", { className: "dru-popup-body", style: { textAlign: "left" } },
            h("div", { className: "dru-popup-icon", style: { textAlign: "center" } }, "📣"),
            h("div", { className: "dru-popup-title", style: { textAlign: "center" } }, popup.title || "公告"),
            popup.body ? h("div", { className: "dru-ann-item-body", style: { marginTop: 8 } }, popup.body) : null,
            popup.image ? h("img", { className: "dru-ann-img", src: popup.image, alt: "公告图片" }) : null
          ),
          h("div", { className: "dru-popup-foot" },
            h("button", { type: "button", title: "关闭并记为已读", onClick: dismiss }, "关闭"),
            // 「已读」与「关闭」走**同一个**收尾函数（契约只有一个 /click，两个入口不该有两种行为）
            h("button", { type: "button", disabled: closing, onClick: dismiss }, closing ? "处理中…" : "已读")
          )
        )
      );
    }

    // ── 图标 ────────────────────────────────────────────────────────────────
    // 「远程访问」栏目图标沿用面板 emoji 图标体系：📱 更贴合“手机/另一台电脑远程访问”语义
    // （原 🖥 已随入口迁移调整）；栏目导航 label 与栏目头部均使用它。

    // ── 版本与更新卡片（自管理：市场没有更新按钮，这里提供在线一键更新/彻底卸载） ──
    // 数据来自 node 半的 /dsh-remote/self* 路由；逻辑均在插件 node 半实现，
    // 因此无论插件从「插件市场」还是 npx 安装，界面与行为完全一致。
    //
    // 【0.6.9 冻结契约】——**每个新字段都必须特性检测**，缺字段要优雅降级
    // （否则面板会在旧 node 半上白屏/报错）：
    //   GET  /dsh-remote/self               → { version, runtimeReady, channel? }
    //   GET  /dsh-remote/self/update-log    → { running, log, failure?, channel?,
    //                                           startedAt?, elapsedMs?, idleMs?, idleThresholdMs?, stalled? }
    //   POST /dsh-remote/self/update         → { ok, channel? }
    //   POST /dsh-remote/self/update/cancel  → { ok, killed, cleared }（旧 node 半无此路由 → 404 → 隐藏按钮并给一句人话）
    //   failure.failCode 可能是 update_stalled（看门狗判定无输出）/ user_cancelled（用户主动取消）等
    // 「已用时 / 无输出时长」在字段缺失时用本地观测兜底（startedAt/日志变化时间），保证旧宿主也看得见。
    var UPDATE_IDLE_HINT_MS = 20000;   // 无新日志超过 20s → 灰字提示（不惊动用户）
    var UPDATE_CANCEL_IDLE_MS = 90000; // 超过 90s 无变化 → 出现「取消并重试」（旧宿主无 idleThresholdMs 时的兜底）
    /** 更新通道 → 人话（channel 也可能是具体版本号）。 */
    var UPDATE_CHANNEL_COPY = { latest: "稳定版", beta: "预览版", next: "预览版", rc: "候选版" };
    function updateChannelText(ch) {
      var c = String(ch || "").trim();
      if (!c) return "";
      var friendly = UPDATE_CHANNEL_COPY[c];
      if (friendly) return friendly + "（" + c + "）";
      if (/^\d/.test(c)) return "指定版本（" + c + "）";
      return c;
    }
    /**
     * fail_code → 人话补一句。**只映射能确定的码**；未知码返回空串（不编造原因，
     * 由服务端 detail 说明）。update_stalled 是 0.6.9 看门狗新增：更新进程长时间无输出。
     */
    var UPDATE_FAIL_COPY = {
      update_stalled: "更新进程长时间没有响应，已自动换源重试；若长时间没有变化，可点「取消并重试」。",
      user_cancelled: "更新已被取消，可以重新点「一键更新」再试一次。",
      npx_cmd_unavailable: "本机找不到可用的安装命令（npx）：请先安装 Node.js，或重启一次 dsh web 后重试。",
      node_missing: "本机没有找到 Node.js：请先安装 Node.js 后重试。",
      node_too_old: "本机 Node.js 版本过低（需要 20 以上）：升级 Node.js 后重试。",
      npm_unreachable: "连不上软件源：请检查网络后重试（面板会自动换源）。",
      registry_timeout: "软件源响应超时：稍后重试即可（面板会自动换源）。",
      platform_unsupported: "当前系统不支持自动更新：请按 README 手动安装。",
      runtime_install_timeout: "运行环境安装超时：已自动重试，仍失败可点「取消并重试」。",
    };
    /** 更新进度的本地兜底（旧 node 半不下发进度字段时用）——放组件外，跨渲染保留。 */
    var updTrack = { startedAt: 0, lastChangeAt: 0, lastLog: "" };

    function SelfManageCard() {
      var verArr = useState(null); var ver = verArr[0]; var setVer = verArr[1];       // {version, channel?, runtimeReady}
      var chkArr = useState(null); var chk = chkArr[0]; var setChk = chkArr[1];       // {current, latest, outdated}
      var chkBusyArr = useState(false); var chkBusy = chkBusyArr[0]; var setChkBusy = chkBusyArr[1];
      var upBusyArr = useState(false); var upBusy = upBusyArr[0]; var setUpBusy = upBusyArr[1];
      var unBusyArr = useState(false); var unBusy = unBusyArr[0]; var setUnBusy = unBusyArr[1];
      var logArr = useState(""); var log = logArr[0]; var setLog = logArr[1];         // 更新日志尾部
      var updArr = useState(false); var updating = updArr[0]; var setUpdating = updArr[1]; // 更新任务是否仍在跑
      var doneArr = useState(false); var updated = doneArr[0]; var setUpdated = doneArr[1]; // 本轮已更新完成（提示重启）
      var armArr = useState(false); var armed = armArr[0]; var setArmed = armArr[1];   // 彻底卸载二次确认
      var msgArr = useState(null); var selfMsg = msgArr[0]; var setSelfMsg = msgArr[1]; // {kind, text}
      // 【0.6.9】更新可见性：进度快照（已用时/无输出/是否卡住）+ 取消按钮状态
      var progArr = useState(null); var prog = progArr[0]; var setProg = progArr[1];
      var tickArr = useState(0); var updTick = tickArr[0]; var setTick = tickArr[1];   // 1s 心跳：让「已用时」平滑走字
      var cxBusyArr = useState(false); var cxBusy = cxBusyArr[0]; var setCxBusy = cxBusyArr[1];
      var cxOkArr = useState(null); var cancelOk = cxOkArr[0]; var setCancelOk = cxOkArr[1]; // null=未知 true=可用 false=旧宿主无此接口
      var cxMsgArr = useState(null); var cxMsg = cxMsgArr[0]; var setCxMsg = cxMsgArr[1];    // {kind, text}
      // 【0.6.18】「查看最近一次更新日志」折叠态（追加在既有 state 之后，不动上面的 hook 序号）。
      // 它是"主动查看"的出路：日志自动展开只在更新中/卡住时发生（见 updShowLog），
      // 更新一结束黑框就收起来 —— 但用户事后想回看时必须还有地方点。
      var logOpenArr = useState(false); var logOpen = logOpenArr[0]; var setLogOpen = logOpenArr[1];
      // 最近一次拉到的日志尾巴（**与 log 分开存**的原因见 applyUpdLog 收尾分支：
      // log 只服务于"正在更新"的黑框，收尾即清空；lastLog 留给用户主动回看）。
      var lastLogArr = useState(""); var lastLog = lastLogArr[0]; var setLastLog = lastLogArr[1];
      // A7（2026-11-07 业主）：彻底卸载前先做一次**挽留反馈**（"为什么要卸载？" + 建议），
      // 提交走现有反馈通道（POST /dsh-remote/feedback，kind=uninstall），然后再继续卸载。
      var unrOpenArr = useState(false); var unrOpen = unrOpenArr[0]; var setUnrOpen = unrOpenArr[1];
      var unrReasonArr = useState(""); var unrReason = unrReasonArr[0]; var setUnrReason = unrReasonArr[1];
      var unrNoteArr = useState(""); var unrNote = unrNoteArr[0]; var setUnrNote = unrNoteArr[1];
      var unrBusyArr = useState(false); var unrBusy = unrBusyArr[0]; var setUnrBusy = unrBusyArr[1];
      var unrErrArr = useState(null); var unrErr = unrErrArr[0]; var setUnrErr = unrErrArr[1];
      // 2026-11-07 业主：版本卡里给出可复制的安装/更新命令（npm 包名保持不变：@mrrisega/dsh-remote）。
      var INSTALL_CMD = "npx @mrrisega/dsh-remote@latest";
      var instCopyArr = useState(false); var instCopied = instCopyArr[0]; var setInstCopied = instCopyArr[1];

      var loadVer = useCallback(function () {
        api("/dsh-remote/self").then(function (b) {
          if (b && b.ok) setVer(b);
        }).catch(function () {});
      }, []);

      var doCheck = useCallback(function () {
        setChkBusy(true);
        api("/dsh-remote/self/update-check").then(function (b) {
          if (b && b.ok) setChk(b);
          else setSelfMsg({ kind: "err", text: "检查更新失败：" + ((b && (b.error || b.detail)) || "未知错误") });
        }).catch(function (e) {
          setSelfMsg({ kind: "err", text: "无法连接更新服务：" + e.message });
        }).finally(function () { setChkBusy(false); });
      }, []);

      /**
       * 处理一次 /self/update-log 响应：刷新日志、进度指标、失败原因与版本；
       * running=true → 继续跟踪；running=false → 收尾（进程结束 ≠ 更新成功）。
       */
      var applyUpdLog = useCallback(function (b) {
        if (!b || !b.ok) return;
        var now = Date.now();
        var nextLog = typeof b.log === "string" ? b.log : "";
        if (nextLog !== updTrack.lastLog) { updTrack.lastLog = nextLog; updTrack.lastChangeAt = now; }
        setLog(nextLog);
        var running = !!b.running;
        var startedAt = Number(b.startedAt) > 0 ? Number(b.startedAt) : 0;
        if (running && !updTrack.startedAt) updTrack.startedAt = startedAt || now;
        if (!running) updTrack.startedAt = 0;
        var hasIdle = isFinite(Number(b.idleMs));
        setProg({
          running: running,
          at: now,
          startedAt: startedAt || updTrack.startedAt || 0,
          elapsedMs: isFinite(Number(b.elapsedMs)) ? Number(b.elapsedMs) : 0,
          // 旧宿主没有 idleMs → 用「日志最后一次变化的本地时间」兜底
          idleMs: hasIdle ? Number(b.idleMs) : (running && updTrack.lastChangeAt ? now - updTrack.lastChangeAt : 0),
          idleThresholdMs: isFinite(Number(b.idleThresholdMs)) ? Number(b.idleThresholdMs) : 0,
          stalled: b.stalled === true,
          channel: typeof b.channel === "string" ? b.channel : ""
        });
        if (running) { setUpdating(true); return; }
        setUpdating(false);
        // 关键:进程结束 ≠ 更新成功。以前这里无条件显示"已更新完成"，
        // 于是 spawn 失败（例如 npx 不可用）时界面只报成功、真实原因躺在日志里 ——
        // 用户看到的就是"点了一键修复没反应"。现在按失败信息与版本是否变化如实反馈。
        if (b.failure && b.failure.failCode === "user_cancelled") {
          // 用户自己点的取消：不是错误，用中性提示，不刷红字
          setUpdated(false);
          setSelfMsg({ kind: "warn", text: UPDATE_FAIL_COPY.user_cancelled });
        } else if (b.failure && b.failure.detail) {
          setUpdated(false);
          setSelfMsg({
            kind: "err",
            text: "更新失败：" + b.failure.detail + failCodeHint(b.failure.failCode, b.failure.detail) + "（可查看下方日志，或点「一键更新」重试）"
          });
        } else {
          setUpdated(true);
        }
        // 【0.6.18】收尾时必须**主动收起黑框**：`log` 来自宿主那个只增不减的持久文件，
        // 不清掉的话下一次渲染（以及刷新页面后的 mount 探测）会把它原样拉回来 ——
        // 那就是"更新早就结束了、黑框却永远挂在面板上"的另一半原因。
        // 主动查看的路留在「查看最近一次更新日志」折叠里：把这份尾巴另存进 lastLog 再清空 log。
        setLastLog(nextLog);
        setLog("");
        loadVer();
        doCheck();
      }, [loadVer, doCheck]);

      /**
       * fail_code → 人话（未知码返回空串：不编造原因，交给服务端 detail）。
       * detail 已经说了同一件事时不重复刷一遍（0.6.9 的 update_stalled 就属于这种情况）。
       */
      function failCodeHint(code, detail) {
        var txt = UPDATE_FAIL_COPY[String(code || "")];
        if (!txt) return "";
        var key = txt.split(/[，；。]/)[0];
        if (detail && key && String(detail).indexOf(key) !== -1) return "";
        return " ｜ " + txt;
      }

      // 一次性拉取更新状态：点击更新后立刻同步一次；面板打开时也探一次（更新可能是在别处点起的）
      var logTimer = useCallback(function () {
        return api("/dsh-remote/self/update-log").then(function (b) {
          applyUpdLog(b);
        }).catch(function () { /* 探测失败不影响面板 */ });
      }, [applyUpdLog]);

      useEffect(function () { loadVer(); doCheck(); logTimer(); }, [loadVer, doCheck, logTimer]);
      // 更新进行中：每 2s 拉日志+进度；结束（running=false）时由 applyUpdLog 收尾并清掉定时器
      useEffect(function () {
        if (!updating) return undefined;
        var iv = setInterval(function () { logTimer(); }, 2000);
        return function () { clearInterval(iv); };
      }, [updating, logTimer]);
      // 「已用时」走字：只在更新中开 1s 心跳（尊重 reduced-motion 也不影响，纯文本更新）
      useEffect(function () {
        if (!updating) return undefined;
        var iv = setInterval(function () { setTick(function (v) { return v + 1; }); }, 1000);
        return function () { clearInterval(iv); };
      }, [updating]);
      // 注：updTick 只用于触发重渲染（setTick 的引用是稳定的），不进依赖列表

      var doUpdate = function () {
        setUpBusy(true);
        setUpdated(false);
        setSelfMsg(null);
        setCxMsg(null);
        post("/dsh-remote/self/update", {}).then(function (b) {
          if (b && b.ok && b.mode === "live") {
            // 0.8.1：插件半已经下载并换版（不再暂存给"下次打开"）。等宿主 HMR 热加载完成后自动刷新。
            var liveTarget = String(b.toVersion || "");
            setSelfMsg({ kind: "ok", text: "新版本" + (liveTarget ? " " + liveTarget : "") + " 已下载并换版，正在热加载…（不需要退出应用）" });
            setUpdating(true);
            var liveTries = 0;
            var livePoll = setInterval(function () {
              liveTries += 1;
              api("/dsh-remote/self").then(function (s) {
                if (s && s.ok && liveTarget && String(s.version) === liveTarget) {
                  clearInterval(livePoll);
                  setSelfMsg({ kind: "ok", text: "已升级到 " + liveTarget + "，页面即将自动刷新…" });
                  setUpdating(false);
                  setTimeout(function () { try { location.reload(); } catch (e) { /* 忽略 */ } }, 600);
                } else if (liveTries >= 40) {
                  clearInterval(livePoll);
                  setUpdating(false);
                  setSelfMsg({ kind: "err", text: "文件已更新，但热加载未在 40 秒内完成：请点「重启 dsh web」或重新打开应用后再试一次。" });
                }
              }).catch(function () {
                if (liveTries >= 40) { clearInterval(livePoll); setUpdating(false); }
              });
            }, 1000);
            logTimer();
          } else if (b && b.ok) {
            setSelfMsg({ kind: "ok", text: "更新已在后台开始，正在下载安装…（本页会实时显示进度日志、已用时与通道）" });
            setUpdating(true);
            logTimer();
          } else {
            var detail = String((b && (b.detail || b.error)) || "更新启动失败");
            // 另一种常见情况：node 半返回 ok:false + “已有更新在进行中” → 转为跟踪进度而非报错
            api("/dsh-remote/self/update-log").then(function (lb) {
              if (lb && lb.ok && lb.running) {
                setSelfMsg({ kind: "ok", text: "检测到已有一次更新正在进行，正在跟踪进度…" });
                setUpdating(true);
                logTimer();
              } else {
                setSelfMsg({ kind: "err", text: detail });
              }
            }).catch(function () { setSelfMsg({ kind: "err", text: detail }); });
          }
        }).catch(function (e) {
          setSelfMsg({ kind: "err", text: "更新失败：" + e.message });
        }).finally(function () { setUpBusy(false); });
      };

      /**
       * 取消更新：POST /dsh-remote/self/update/cancel（结束挂死的更新进程 + 清标记）。
       * retry=true → 取消成功后立刻重新点一次「一键更新」（即按钮上的「取消并重试」）。
       * 旧 node 半没有这个路由 → 404 → 隐藏按钮并给一句能照做的话（不把用户留在死胡同）。
       */
      var doCancelUpdate = function (retry) {
        setCxBusy(true);
        setCxMsg(null);
        post("/dsh-remote/self/update/cancel", {}).then(function (b) {
          if (!b || !b.ok) throw new Error((b && (b.detail || b.error)) || "取消失败");
          setCancelOk(true);
          setUpdating(false);
          setUpdated(false);
          setProg(null);
          updTrack.startedAt = 0;
          setCxMsg({
            kind: b.cleared === false ? "warn" : "ok",
            text: b.cleared === false
              ? "取消请求已发出，但更新标记没能清掉：请刷新页面；若仍显示「正在更新」，重启一次 dsh web 即可。"
              : ("已取消本次更新" + (b.killed === true ? "（更新进程已结束）" : "") + (retry ? "，正在重新开始…" : "，可以重新点「一键更新」再试一次。"))
          });
          loadVer();
          if (retry && b.cleared !== false) doUpdate();
        }).catch(function (e) {
          if (e && e.status === 404) {
            // 旧宿主：没有取消接口 → 永久隐藏该按钮，只留人话提示
            setCancelOk(false);
            setCxMsg({ kind: "warn", text: "当前插件版本还不支持一键取消更新：请刷新页面；若仍卡在「正在更新」，重启一次 dsh web 后重新点「一键更新」即可。" });
          } else {
            setCxMsg({ kind: "err", text: "取消失败：" + ((e && e.message) || "未知错误") + "（更新进程可能仍在运行；可稍后重试，或重启一次 dsh web）" });
          }
        }).finally(function () { setCxBusy(false); });
      };

      /** A7 弹层：为什么要卸载？+ 原因单选 + 建议 + 「仍要卸载 / 我再想想」。 */
      function renderUninstallFeedback() {
        var close = function () { if (!unrBusy) setUnrOpen(false); };
        return iaDialog(Object.assign({
          title: "卸载前，想听听你的想法",
          sub: "提交后会继续卸载；也可以点「我再想想」退出",
          onClose: close,
          foot: [
            h("button", { type: "button", className: "dru-ia-btn", disabled: unrBusy, onClick: close }, "我再想想"),
            h("button", {
              type: "button", className: "dru-ia-btn is-danger", disabled: unrBusy,
              onClick: function () { submitUninstallFeedback(true); }
            }, unrBusy ? "提交中…" : "仍要卸载")
          ],
          children: [
          h("div", { className: "dru-ia-field dru-field" },
            h("div", { className: "dru-ia-label" }, "为什么要卸载？"),
            h("div", { className: "dru-ia-list" }, UNINSTALL_REASONS.map(function (r) {
              return h("label", { key: r.id, className: "dru-ia-row dru-ia-row-compact", style: { cursor: "pointer" } },
                h("input", {
                  type: "radio", name: "dru-uninstall-reason", value: r.id,
                  checked: unrReason === r.id, disabled: unrBusy,
                  onChange: function () { setUnrReason(r.id); setUnrErr(null); }
                }),
                h("span", { className: "dru-ia-row-main" }, h("span", { className: "dru-ia-row-title" }, r.label)));
            })),
            unrErr ? h("div", { className: "dru-ia-err", role: "alert" }, unrErr) : null),
          h("div", { className: "dru-ia-field dru-field" },
            h("label", { className: "dru-ia-label", htmlFor: "dru-uninstall-note" }, "还有什么想告诉我们的？（可选）"),
            h("textarea", {
              id: "dru-uninstall-note", className: "dru-ia-input", rows: 3, value: unrNote,
              placeholder: "比如卡在哪一步、希望我们怎么改", disabled: unrBusy,
              onChange: function (e) { setUnrNote(e.target.value); }
            })),
          // 后果说明（业主 A7：卸载前讲清楚会发生什么；也让"不再保留 bridge/配置"的文案有落点）
          h("div", { className: "dru-ia-hint" },
            "仍要卸载会：① 停止并移除 bridge 自启动服务；② 清空本地配置目录（~/.dsh-remote：账号、设备密钥、固化运行时等）。此操作不可撤销。")
        ] }));
      }
      // Esc 关闭（弹层键盘契约；与面板里 iaDialog 的交互保持一致）
      useEffect(function () {
        if (!unrOpen) return undefined;
        var onKey = function (ev) {
          try {
            if (!ev) return;
            if (ev.key === "Escape" || ev.keyCode === 27) { if (!unrBusy) setUnrOpen(false); }
          } catch (e) { /* 忽略 */ }
        };
        try { document.addEventListener("keydown", onKey, true); } catch (e) { /* 忽略 */ }
        return function () { try { document.removeEventListener("keydown", onKey, true); } catch (e) { /* 忽略 */ } };
      }, [unrOpen, unrBusy]);

      /** 挽留反馈的选项（业主：几个原因单选 + 可填建议）。 */
      var UNINSTALL_REASONS = [
        { id: "unstable", label: "功能不好用 / 不稳定" },
        { id: "complex", label: "太复杂，看不懂怎么用" },
        { id: "alternative", label: "已经有别的替代工具" },
        { id: "resource", label: "占用资源 / 影响电脑运行" },
        { id: "temporary", label: "只是临时不用了，以后可能再装" },
        { id: "other", label: "其它原因" }
      ];
      /** A7：点「彻底卸载」→ 先弹挽留反馈（不直接卸载；确认语义由这个弹层承担）。 */
      var doUninstall = function () {
        setUnrReason("");
        setUnrNote("");
        setUnrErr(null);
        setUnrOpen(true);
      };
      /** 提交挽留反馈（失败也继续卸载：反馈是"尽量收集"，不能反过来卡住用户）。 */
      var submitUninstallFeedback = function (thenUninstall) {
        if (unrBusy) return;
        var reason = String(unrReason || "");
        if (!reason) { setUnrErr("请选择一个卸载原因（必选）"); return; }
        var hit = null;
        for (var i = 0; i < UNINSTALL_REASONS.length; i++) { if (UNINSTALL_REASONS[i].id === reason) { hit = UNINSTALL_REASONS[i]; break; } }
        var content = "[卸载反馈] 原因：" + ((hit && hit.label) || reason)
          + (unrNote.trim() ? ("\n建议：" + unrNote.trim()) : "");
        setUnrBusy(true);
        setUnrErr(null);
        post("/dsh-remote/feedback", { kind: "uninstall", category: "uninstall", content: content })
          .catch(function () { /* 反馈失败静默：不能因此拦住用户卸载 */ })
          .finally(function () {
            setUnrBusy(false);
            setUnrOpen(false);
            if (thenUninstall) runUninstall();
          });
      };
      var runUninstall = function () {
        setUnBusy(true);
        setSelfMsg(null);
        // 卸载：服务端现在"先卸插件、先回响应、慢活交子进程"，正常应在 1 秒内返回；
        // 给 20s 上界，超时也要给用户一句能照做的话（而不是永久转圈）。
        postWithTimeout("/dsh-remote/self/uninstall", {}, 20000).then(function (b) {
          if (b && b.ok) {
            setArmed(false);
            // 优先展示服务端 detail（含 bridge 自启动/配置目录的逐项清理结果与重启提示）；
            // 兜底文案同样说明 bridge 自启动服务与本地配置目录会一并移除/清空
            var detail = b && b.detail ? String(b.detail) : "";
            setSelfMsg({ kind: "ok", text: detail || "已彻底卸载：插件引用、bridge 自启动服务与本地配置目录（账号/密钥/运行时等）已一并移除并清空。请重启 dsh web 后完全生效（本栏目将消失）；如需再次使用，在插件市场搜索「dsh-remote-web」重新安装，或执行 npx @mrrisega/dsh-remote。" });
          } else {
            setArmed(false);
            setSelfMsg({ kind: "err", text: "卸载失败：" + ((b && (b.error || b.detail)) || "未知错误") });
          }
        }).catch(function (e) {
          setArmed(false);
          setSelfMsg({ kind: e && e.timeout ? "warn" : "err", text: (e && e.timeout ? "" : "卸载失败：") + e.message });
        }).finally(function () { setUnBusy(false); });
      };

      var outdated = !!(chk && chk.outdated && chk.latest && chk.latest !== chk.current);
      var currentV = (ver && ver.version) || (chk && chk.current) || "…";
      var runtimeReady = ver ? !!ver.runtimeReady : null;
      // 通道：GET /self 的 channel 优先（字段可能不存在 → 不渲染任何通道 chip，旧宿主照常工作）
      var channel = (ver && typeof ver.channel === "string" && ver.channel) || (prog && prog.channel) || "";
      // 进度指标（字段缺失时用本地观测兜底）：已用时 / 无输出时长 / 是否卡住
      var progRunning = !!(prog && prog.running);
      var elapsedBase = prog && prog.elapsedMs > 0 ? prog.elapsedMs
        : (prog && prog.startedAt ? Math.max(0, Date.now() - prog.startedAt) : 0);
      var elapsedShown = prog && prog.at ? elapsedBase + Math.max(0, Date.now() - prog.at) : elapsedBase;
      var idleShown = prog ? prog.idleMs + (prog.at ? Math.max(0, Date.now() - prog.at) : 0) : 0;
      var cancelAfterMs = prog && prog.idleThresholdMs > 0 ? prog.idleThresholdMs : UPDATE_CANCEL_IDLE_MS;
      // 「卡住」只采信服务端判定（stalled=true）；旧宿主没有该字段时退化为下面的「无输出」灰字提示，
      // 不自己编一个「卡住」结论（避免误报）。
      var stalled = !!(prog && prog.stalled);
      var canCancel = updating && cancelOk !== false && ((prog && prog.stalled) || idleShown >= cancelAfterMs);
      var idleHint = progRunning && !stalled && idleShown >= UPDATE_IDLE_HINT_MS;
      /**
       * 更新日志黑框**什么时候自动展开**（0.6.18 修的"永久不消失"）：
       *   只有「更新真的在跑」或「服务端判定卡住」时才自动摊开 —— 那是用户此刻需要看的唯一信息。
       *
       * 为什么原来会永久显示：`log` 来自宿主持久文件 `.dsh-update.log` 的 24 行尾
       * （`/self/update-log` 的 `tailOf`），文件只 append 从不截断；而收尾分支
       * （applyUpdLog 的 running=false 路径）只 `setUpdating(false)`、**从不 `setLog("")`**。
       * 于是"更新结束"这个事实在界面上只体现为进度指标消失，黑框还在；刷新页面又会重新拉回旧尾巴。
       *
       * 注意判据里**保留 `prog.stalled`**：更新进程已退出但被判为卡住时，日志正是证据，
       * 不能跟着 running=false 一起收起来（那等于把失败现场藏了）。
       */
      var updShowLog = !!(updating || (prog && prog.stalled));

      return h("div", { className: "dru-card", style: { marginTop: 2 } },
        h("h3", null, "🔄 版本与更新"),
        // ① 版本行：版本号（大字）+ 通道 chip + 新旧状态
        h("div", { className: "dru-ver-head" },
          h("span", { className: "dru-ver-num" }, "插件 v" + currentV),
          channel ? h("span", { className: "dru-ver-chip", title: "当前更新通道：" + channel }, "通道 " + updateChannelText(channel)) : null,
          chk === null && chkBusy ? h("span", { className: "dru-meta", style: { margin: 0 } }, "（检查新版本中…）") : null,
          chk && outdated
            ? h("span", { className: "dru-ver-badge dru-ver-badge-new" }, "发现新版本 v" + chk.latest)
            : chk && !outdated ? h("span", { className: "dru-ver-badge dru-ver-badge-ok" }, "已是最新版本") : null
        ),
        // 安装 / 更新命令（可复制；复用账号卡那套 .dru-copy-* 样式与反馈）
        h("div", { className: "dru-copy-row", style: { marginTop: 8 } },
          h("div", { className: "dru-copy-label" }, "安装 / 更新命令"),
          h("div", { className: "dru-copy-box" },
            h("span", { className: "dru-code-val" }, INSTALL_CMD),
            h("button", {
              type: "button",
              className: "dru-copy-btn" + (instCopied ? " copied" : ""),
              "aria-label": "复制安装命令",
              onClick: function () {
                copyText(INSTALL_CMD).then(function (done) {
                  if (!done) { setSelfMsg({ kind: "err", text: "复制失败：请手动选中上面的命令复制（浏览器可能限制了剪贴板权限）" }); return; }
                  setInstCopied(true);
                  try { setTimeout(function () { setInstCopied(false); }, 1600); } catch (e) { /* 忽略 */ }
                });
              }
            }, instCopied ? "✅ 已复制" : "复制命令")
          ),
          h("div", { className: "dru-hint", style: { marginTop: 6 } }, "已安装的更新：重跑这条命令即可。")
        ),
        h("div", { className: "dru-meta" },
          runtimeReady === false
            ? "⚠ 后台服务运行环境缺失（点下方「一键更新」会自动补齐并启动，不用手动装）"
            : runtimeReady === true ? "后台服务运行环境正常" : "正在读取运行环境…"
        ),
        // ② 更新进行中：进度指标（已用时 / 距上次输出）+ 卡住告警（0.6.9 看门狗冻结契约）
        updating || progRunning
          ? h("div", { className: "dru-ver-metrics", role: "status" },
              h("div", { className: "dru-ver-metric" },
                h("span", null, "更新状态"),
                h("span", null, h("span", { className: "dru-spin", "aria-hidden": "true" }), " 正在进行")
              ),
              h("div", { className: "dru-ver-metric" }, h("span", null, "已用时"), h("span", null, fmtDuration(elapsedShown))),
              h("div", { className: "dru-ver-metric" },
                h("span", null, "距上次输出"),
                h("span", null, idleShown < 1500 ? "刚刚" : fmtDuration(idleShown))
              ),
              channel ? h("div", { className: "dru-ver-metric" }, h("span", null, "更新通道"), h("span", null, channel)) : null
            )
          : null,
        stalled
          ? h("div", { className: "dru-stall", role: "alert" },
              h("b", null, "疑似卡住"),
              "（已 " + Math.round(idleShown / 1000) + " 秒无输出），正在自动换源重试…",
              "已经等了 " + fmtDuration(elapsedShown) + "；若长时间没有变化，可点下方「取消并重试」。",
              cancelOk === false
                ? h("div", { style: { marginTop: 6 } },
                    "当前插件版本还不支持一键取消：可刷新页面；若仍卡在「正在更新」，重启一次 dsh web 后重新点「一键更新」即可。")
                : null
            )
          : idleHint
            ? h("div", { className: "dru-hint", style: { marginTop: 8 } },
                "已 " + Math.round(idleShown / 1000) + " 秒没有新输出（总计 " + fmtDuration(elapsedShown) + "）：安装过程偶尔会安静一会儿，超过 " + Math.round(cancelAfterMs / 1000) + " 秒没变化会出现「取消并重试」。")
            : null,
        // ③ 操作区（主操作 / 检查 / 取消并重试 / 彻底卸载）
        //
        // ★ 2026-09-25（用户反馈 fb_4cc2c9df749c 原话：「我的端口不是 3080，**没找到一键更新的按钮**」）：
        //   已是最新版时按钮写的是「重新检查 / 修复」—— 用户按字面找「一键更新」，找不到就以为
        //   面板没有修复入口。现在：按钮直接自称「一键修复 / 重装运行环境」，并在下面补一句
        //   「已是最新版本」+ 该做什么，让"修不好"的出路不再藏在按钮文案里。
        !outdated
          ? h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "已是最新版本 v" + (ver && ver.version ? ver.version : "（未知）")
              + "。若手机连不上或后台服务没起来，点「一键修复 / 重装运行环境」会重新补装并拉起后台服务，不需要其他操作。")
          : null,
        h("div", { className: "dru-actions", style: { marginTop: 10 } },
          outdated
            ? h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: upBusy || unBusy || chkBusy || updating, onClick: doUpdate },
                upBusy ? "更新启动中…" : updating ? "正在更新…" : "一键更新到 v" + chk.latest)
            : h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: upBusy || unBusy || chkBusy || updating, onClick: doUpdate },
                updating ? "正在更新…" : (ver && !ver.runtimeReady) ? "安装并启动（一键修复）" : "一键修复 / 重装运行环境"),
          h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: chkBusy || updating || upBusy, onClick: doCheck }, chkBusy ? "检查中…" : "检查更新"),
          canCancel
            ? h("button", {
                type: "button",
                className: "dru-btn dru-btn-danger",
                disabled: cxBusy || upBusy,
                title: "结束卡住的更新进程并清除更新标记，然后重新开始一次",
                onClick: function () { doCancelUpdate(true); }
              }, cxBusy ? "取消中…" : "取消并重试")
            : null,
          h("button", {
            type: "button",
            className: "dru-btn dru-btn-danger",
            style: { marginLeft: "auto" },
            disabled: unBusy || updating || upBusy,
            onClick: doUninstall
          }, unBusy ? "卸载中…" : "彻底卸载")
        ),
        cxMsg ? h("div", { className: "dru-msg dru-msg-" + cxMsg.kind }, cxMsg.text) : null,
        updated
          ? h("div", { className: "dru-msg dru-msg-ok" },
              "✅ 更新已完成，最新代码已就位。请", h("strong", null, "重启 dsh web"), "后生效；后台服务会随系统自启自动运行新版本。")
          : null,
        // ④ 更新日志：**只在真的在更新（或服务端判定卡住）时**自动摊开。
        //    旧实现是 `log ? … : null` —— 只看"日志非空"，而日志来自宿主持久文件、
        //    收尾又不清空 → 更新结束后黑框仍在，刷新页面还把它拉回来（用户报的"永久不消失"）。
        updShowLog && log ? h("div", { className: "dru-up-log", title: "更新日志（尾部）" }, log) : null,
        // ⑤ 主动回看：更新结束后黑框收起，但日志不该消失得无影无踪（排查还要用）。
        //    复用 .dru-disclose（账号卡那一处才是 .dru-disclose-inline，这里保持整行）。
        !updShowLog && h("button", {
          type: "button",
          className: "dru-disclose",
          style: { marginTop: 8 },
          "aria-expanded": logOpen ? "true" : "false",
          onClick: function () {
            var next = !logOpen;
            setLogOpen(next);
            if (next) logTimer();   // 展开时才去拉一次（不展开就不打扰宿主）
          }
        },
          h("span", null, "查看最近一次更新日志"),
          h("span", { className: "dru-disclose-caret", "aria-hidden": "true" }, logOpen ? "收起 ▲" : "展开 ▼")
        ),
        !updShowLog && logOpen
          ? (log || lastLog
              ? h("div", { className: "dru-up-log", title: "更新日志（尾部）" }, log || lastLog)
              : h("div", { className: "dru-hint", style: { marginTop: 6 } }, "还没有更新日志（本机没跑过在线更新）。"))
          : null,
        selfMsg ? h("div", { className: "dru-msg dru-msg-" + selfMsg.kind }, selfMsg.text) : null,
        h("div", { className: "dru-hint", style: { marginTop: 8 } },
          "", // A7：二次确认已改成"挽留反馈弹层"（见 renderUninstallFeedback），这里不再有 armed 文案
            "检测新版、一键在线更新、彻底卸载都在本卡片完成；更新卡住时会出现「取消并重试」。"
          + "彻底卸载前会先询问一句卸载原因（可跳过反馈直接卸载）。"),
        unrOpen ? renderUninstallFeedback() : null
      );
    }

    // ── 端到端加密（E2EE，Phase-5）：bridge 状态 → 可读文案映射 ─────────────
    // bridge 启停时把开关结果写入 <relayDir>/.e2ee-state.json（{enabled,reason,profile,epoch,caps}，
    // 见 clients/dsh-remote/e2ee-client.mjs），node 半随 /dsh-remote/status 以 service.e2ee 下发；
    // 此处只做“可读文案”映射（协议 docs/e2ee-protocol.md §2.3/§7.3）。
    var E2EE_DISABLED_COPY = {
      server_disabled: "端到端加密暂不可用（当前为普通安全连接 HTTPS）",
      params_unreachable: "当前为普通安全连接（HTTPS）",
      disabled_by_config: "当前为普通安全连接（HTTPS）",
      derive_failed: "账号密码已变更，需在「🔑 账号」重新登录后恢复端到端加密（当前为普通安全连接（HTTPS））",
    };
    var E2EE_DISABLED_FALLBACK = "当前为普通安全连接（HTTPS）";
    /** 把 service.e2ee 归一化为可读状态行；e2ee 缺失/旧 host 未下发 → null（不打扰）。 */
    function describeE2ee(e2ee) {
      if (!e2ee || typeof e2ee !== "object") return null;
      if (e2ee.enabled === true) return { kind: "ok", text: "🔒 端到端加密已启用（手机解锁后生效）" };
      var reason = typeof e2ee.reason === "string" && e2ee.reason ? e2ee.reason : "";
      var text = E2EE_DISABLED_COPY[reason] || E2EE_DISABLED_FALLBACK; // reason 未知 → 兜底
      return { kind: "off", text: text };
    }

    // ══ 🎉 加入用户交流群引导（实际使用满 2 小时后弹一次；2026-10-23 业主需求）═════
    //
    // 与手机 Web 端共用同一套企业端接口；桌面端浏览器半没有企业端用户 token 直连，
    // 由 node 半 `/dsh-remote/community-invite/*` 用 device-login token 代调（见 lib/index.js 同名注释）。
    //   GET  /dsh-remote/community-invite/status → { ok, show, reason, used_seconds, required_seconds, qr_url }
    //   POST /dsh-remote/community-invite/shown  → { ok:true }（幂等）
    //
    // 纪律（与手机端保持同一套，别改松）：
    // ① **弹不弹完全由服务端 show 决定**：时长口径（relay_sessions 累计 ≥ required_seconds）只在服务端算，
    //    前端一个字节都不自己算；show 非严格 true 一律不弹（fail closed）。
    // ② **每桌面会话一次**：sessionStorage + 内存双标记；服务端 already_shown（show:false）是第二道保险。
    // ③ **「看过即算」**：弹层一显示就 POST shown（幂等）——用户直接关页面/不点按钮也不会被反复骚扰；
    //    两个按钮关闭时**再调一次**同样幂等。
    // ④ **一切失败静默**：不弹、不报错、不阻塞面板主流程（连日志都不往用户面前抛）。
    // ⑤ 二维码降级：qr_url 为空 / 图片加载失败 → 隐藏图片但**保留文案与按钮**（绝不弹空白二维码区）。
    var CI_SEEN_KEY = "dsh-remote-community-invite-seen-v1";
    var ciSeenInMemory = false;   // sessionStorage 不可用（隐私模式）时的兜底：每桌面会话仍只弹一次
    var ciReported = false;       // 已上报 shown 的本地标记（幂等；失败允许关闭时再补一次）
    /** 本桌面会话内是否已弹过（内存 + sessionStorage 双标记）。 */
    function ciSeen() {
      if (ciSeenInMemory) return true;
      try { return sessionStorage.getItem(CI_SEEN_KEY) === "1"; } catch (e) { return false; }
    }
    function ciMarkSeen() {
      ciSeenInMemory = true;
      try { sessionStorage.setItem(CI_SEEN_KEY, "1"); } catch (e) { /* 隐私模式忽略 */ }
    }
    /** 二维码 URL 安全化：只接受 http(s) 绝对地址或站内绝对路径；data:/javascript: 一律不加载。 */
    function ciSafeQrUrl(raw) {
      var s = String(raw || "").trim();
      if (!s) return "";
      if (/^https?:\/\//i.test(s)) return s;
      if (s.charAt(0) === "/" && s.charAt(1) !== "/") {
        var origin = (typeof location !== "undefined" && location && location.origin) || "";
        return origin + s;
      }
      return "";
    }
    /** POST /dsh-remote/community-invite/shown（幂等）。失败静默，并允许关闭时再补一次。 */
    function ciReportShown() {
      if (ciReported) return;
      ciReported = true;
      api("/dsh-remote/community-invite/shown", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
        .then(function (b) { if (!b || b.ok === false) ciReported = false; })
        .catch(function () { ciReported = false; /* 网络失败：关闭时再试一次即可 */ });
    }
    /**
     * 问服务端要不要弹。`alive` 由 effect 的 cleanup 控制：面板卸载后回来的响应直接丢弃。
     * @returns {Promise<{qrUrl:string}|null>} 需要弹 → 返回弹层数据；不弹/失败 → null
     */
    function ciMaybeShow() {
      if (ciSeen()) return Promise.resolve(null);
      return api("/dsh-remote/community-invite/status")
        .then(function (b) {
          if (!b || b.ok === false || b.show !== true) return null; // 服务端说不弹就不弹
          return { qrUrl: ciSafeQrUrl(b.qr_url) };
        })
        .catch(function () { return null; }); // 静默：接口/网络/字段异常一律不弹
    }

    // 【2026-10-24 移除】业主决定：面板不再展示购买协议（协议只在**手机端支付扫码前**展示）。
    // 相关常量 / 渲染函数 / 样式已一并删除；node 半 `GET /dsh-remote/purchase-agreement` 代理保留
    // （手机端 / 其它端后续可复用，见 lib/index.js 同名段注释）。

    // ── 面板主体（渲染于设置页 settings.section 栏目内） ─────────────────────
    // 匿名装机统计的「面板打开」只上报一次/每页（node 半还会每进程去重）。
    var panelOpenedSent = false;
    // ══════════════════════════════════════════════════════════════════════
    // 🧭 面板 IA 基础件（2026-11-07 UX 重做）：内联 SVG 图标 + 弹层（dialog）
    //
    // 为什么图标必须内联 SVG（业主原话「插件端全是文字堆砌，太密集」+ UX 规范）：
    //   ① emoji 是**彩色位图**，跟随不了宿主主题的 currentColor，深色/亮色下观感不稳定；
    //   ② 不同系统 emoji 字形差异巨大（Windows/Mac/iOS），同一个面板会长得不一样；
    //   ③ 16px 的 emoji 在密集列表里视觉重量过大，是"文字堆砌感"的来源之一。
    // 这里只放**本面板新增结构**用到的图标（旧卡片的 emoji 随重做一起不再出现在主界面）。
    // ══════════════════════════════════════════════════════════════════════
    var DRU_ICONS = {
      phone: '<rect x="5" y="2" width="14" height="20" rx="2.5"/><path d="M11 18h2"/>',
      bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
      devices: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
      user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
      x: '<path d="M18 6 6 18M6 6l12 12"/>',
      right: '<path d="m9 18 6-6-6-6"/>',
      left: '<path d="m15 18-6-6 6-6"/>',
      copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
      check: '<path d="M20 6 9 17l-5-5"/>',
      open: '<path d="M7 17 17 7M7 7h10v10"/>',
      key: '<circle cx="7.5" cy="15.5" r="3.5"/><path d="m21 2-9.6 9.6M15 7l3 3"/>',
      qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14h1M20 20h1M17 20h1"/>',
      chat: '<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5 9 9 0 0 1-3.4-.7L3 21l1.7-5.1A8.4 8.4 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z"/>',
      send: '<path d="m22 2-7 20-4-9-9-4 20-7z"/>',
      code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
      link: '<path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
      eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
      eyeoff: '<path d="M17.9 17.9A10.6 10.6 0 0 1 12 19c-6.5 0-10-7-10-7a18 18 0 0 1 4.2-4.9M9.9 4.2A10.6 10.6 0 0 1 12 4c6.5 0 10 7 10 7a18 18 0 0 1-2.2 3.2M2 2l20 20"/>',
      alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>'
    };
    /** 内联 SVG 图标（16px，currentColor）。名字不认识时退化成一个小圆点，绝不抛错。 */
    function druIcon(name, size) {
      var inner = DRU_ICONS[name] || '<circle cx="12" cy="12" r="3"/>';
      return h("svg", {
        width: size || 16, height: size || 16, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true", focusable: "false",
        dangerouslySetInnerHTML: { __html: inner }
      });
    }

    /**
     * 通用弹层（dialog）的**纯渲染函数**（不是组件：本仓库的面板只在少数 harness 里递归展开
     * 函数组件，把弹层做成"组件"会让大量既有用例看不到弹层内容 —— 而且那也不影响真实 React）。
     * 键盘（Esc / Tab 焦点陷阱）与"关闭后焦点回触发按钮"由 RemoteControlSection 里那条
     * `useEffect([iaModal])` 统一负责，见 openIAModal 上方注释。
     *
     * 交互契约（UX 检索：modal focus trap / Esc / focus return）：
     *   · role="dialog" + aria-modal + aria-labelledby（标题始终可见）；
     *   · Esc 关闭；点遮罩关闭；右上角 ✕ 关闭（三者同一动作）；
     *   · 关闭后焦点回到打开前的元素；
     *   · 视觉：宽 480–560、圆角 12、边框 1px、表头/底部操作固定，正文超过 1.5 屏才滚动；
     *   · prefers-reduced-motion 在样式表里统一关掉动效。
     */
    function iaDialog(props) {
      var p = props || {};
      var title = p.title || "";
      var sub = p.sub || "";
      var onClose = p.onClose;
      var labelledBy = "dru-ia-dialog-title";
      var bodyKids = Array.isArray(p.children) ? p.children : [p.children];
      var footKids = Array.isArray(p.foot) ? p.foot : [p.foot];
      var body = [].concat.apply(["div", { className: "dru-ia-dialog-body" }], bodyKids.filter(function (x) { return x !== null && x !== undefined && x !== false; }));
      var headKids = [
        h("div", { className: "dru-ia-dialog-title", id: labelledBy }, title,
          sub ? h("div", { className: "dru-ia-dialog-sub" }, sub) : null),
        h("button", { type: "button", className: "dru-ia-dialog-x", "aria-label": "关闭", onClick: onClose }, druIcon("x"))
      ];
      var kids = [
        h("div", { className: "dru-ia-dialog-head" }, headKids[0], headKids[1]),
        h.apply(null, body)
      ];
      if (p.foot) {
        kids.push(h.apply(null, [].concat.apply(["div", { className: "dru-ia-dialog-foot" }], footKids)));
      }
      return h("div", {
        className: "dru-ia-scrim",
        onMouseDown: function (e) { if (e && e.target === e.currentTarget && onClose) onClose(); }
      },
        h.apply(null, [].concat.apply(["div", {
          className: "dru-ia-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": labelledBy
        }], kids))
      );
    }

    function RemoteControlSection(props) {
      // 🎨 主题（宿主深色/亮色）：订阅外部存储 → 宿主切换时本组件自动重渲染，
      // 根节点上的 data-dru-theme 随之更新，整套 --dru-* 令牌实时切换。
      // 放在全部 useState 之前：不改变既有 hook 序号（useSyncExternalStore 与 useState 各自计数）。
      var theme = useSyncExternalStore(themeSubscribe, themeGet);

      var statusArr = useState(null); var st = statusArr[0]; var setSt = statusArr[1];
      var modeArr = useState("saas"); var mode = modeArr[0]; var setMode = modeArr[1];   // saas | local
      var viewArr = useState("home"); var view = viewArr[0]; var setView = viewArr[1];   // home | feedback | invite | wechat
      var busyArr = useState(""); var busy = busyArr[0]; var setBusy = busyArr[1];
      var msgArr = useState(null); var message = msgArr[0]; var setMessage = msgArr[1];
      // 注：邀请区复制反馈已迁到 viewstate 末端的 inviteCopied（0.6.9）；这个 hook 保留占位，
      // 避免后续所有 hook 序号前移（本组件大量 useCallback/useEffect 依赖稳定序号）。
      var copiedArr = useState(false); var copied = copiedArr[0]; var setCopied = copiedArr[1];

      // 我的信息(个人中心)数据
      var acctArr = useState(null); var account = acctArr[0]; var setAccount = acctArr[1];
      var quotaArr = useState(null); var quota = quotaArr[0]; var setQuota = quotaArr[1];
      var inviteArr = useState(null); var inviteData = inviteArr[0]; var setInviteData = inviteArr[1];
      var pubArr = useState(null); var pub = pubArr[0]; var setPub = pubArr[1];

      // 登录表单字段
      var phoneArr = useState(""); var phone = phoneArr[0]; var setPhone = phoneArr[1];
      var passArr = useState(""); var pass = passArr[0]; var setPass = passArr[1];
      var lcapArr = useState(null); var lcap = lcapArr[0]; var setLcap = lcapArr[1]; // {id, svg}
      var lcapTxtArr = useState(""); var lcapTxt = lcapTxtArr[0]; var setLcapTxt = lcapTxtArr[1];
      // 注册表单字段
      var rphoneArr = useState(""); var rphone = rphoneArr[0]; var setRphone = rphoneArr[1];
      var rpassArr = useState(""); var rpass = rpassArr[0]; var setRpass = rpassArr[1];
      var rpass2Arr = useState(""); var rpass2 = rpass2Arr[0]; var setRpass2 = rpass2Arr[1];
      var rsmsArr = useState(""); var rsms = rsmsArr[0]; var setRsms = rsmsArr[1];
      var rsmsBtnArr = useState("获取验证码"); var rsmsBtn = rsmsBtnArr[0]; var setRsmsBtn = rsmsBtnArr[1];
      var rcapArr = useState(null); var rcap = rcapArr[0]; var setRcap = rcapArr[1];
      var rcapTxtArr = useState(""); var rcapTxt = rcapTxtArr[0]; var setRcapTxt = rcapTxtArr[1];
      var rInviteArr = useState(""); var rInvite = rInviteArr[0]; var setRInvite = rInviteArr[1];
      // 注册 tab(登录/注册)
      var authTabArr = useState("login"); var authTab = authTabArr[0]; var setAuthTab = authTabArr[1];

      // 自建服务表单字段
      var shArr = useState(""); var selfHost = shArr[0]; var setSelfHost = shArr[1];
      var lkArr = useState(""); var localKey = lkArr[0]; var setLocalKey = lkArr[1];

      // ── 📱 远程访问卡（一次性访问密钥 + 已授权设备管理）——放在全部既有字段之后，保持既有 hook 序号 ──
      var akeyArr = useState(null); var akey = akeyArr[0]; var setAkey = akeyArr[1];             // {url,key,expires_at,ttl_ms,qr_data_url}
      var akeyBusyArr = useState(false); var akeyBusy = akeyBusyArr[0]; var setAkeyBusy = akeyBusyArr[1];
      var akeyMsgArr = useState(null); var akeyMsg = akeyMsgArr[0]; var setAkeyMsg = akeyMsgArr[1]; // {kind,text}
      var nowTickArr = useState(function () { return Date.now(); }); var nowTick = nowTickArr[0]; var setNowTick = nowTickArr[1];
      var copiedKeyArr = useState(false); var copiedKey = copiedKeyArr[0]; var setCopiedKey = copiedKeyArr[1];
      var devSessArr = useState(null); var devSessions = devSessArr[0]; var setDevSessions = devSessArr[1]; // null=未加载
      var devOpenArr = useState(false); var devOpen = devOpenArr[0]; var setDevOpen = devOpenArr[1];
      var devBusyArr = useState(""); var devBusy = devBusyArr[0]; var setDevBusy = devBusyArr[1];
      var devMsgArr = useState(null); var devMsg = devMsgArr[0]; var setDevMsg = devMsgArr[1];
      var armedDevArr = useState(null); var armedDev = armedDevArr[0]; var setArmedDev = armedDevArr[1]; // 待二次确认的 session id（取消配对）
      var armedDelArr = useState(null); var armedDel = armedDelArr[0]; var setArmedDel = armedDelArr[1]; // 待二次确认的 session id（删除记录）
      var purgeArmedArr = useState(false); var purgeArmed = purgeArmedArr[0]; var setPurgeArmed = purgeArmedArr[1]; // 清理已解绑二次确认
      // ── 🔒 修改密码（已登录 SaaS，短信重置）状态：放在全部既有字段之后，保持既有 hook 序号 ──
      // 成功后企业端使该账号全部授权设备/会话失效（含 E2EE 派生口令）→ 本地登出、用新密码重新登录。
      var pwdOpenArr = useState(false); var pwdOpen = pwdOpenArr[0]; var setPwdOpen = pwdOpenArr[1];   // 小表单展开
      var pwdCapArr = useState(null); var pwdCap = pwdCapArr[0]; var setPwdCap = pwdCapArr[1];          // {id,svg} 图形验证码
      var pwdCapTxtArr = useState(""); var pwdCapTxt = pwdCapTxtArr[0]; var setPwdCapTxt = pwdCapTxtArr[1];
      var pwdSmsArr = useState(""); var pwdSms = pwdSmsArr[0]; var setPwdSms = pwdSmsArr[1];
      var pwdSmsBtnArr = useState("获取验证码"); var pwdSmsBtn = pwdSmsBtnArr[0]; var setPwdSmsBtn = pwdSmsBtnArr[1];
      var pwdNewArr = useState(""); var pwdNew = pwdNewArr[0]; var setPwdNew = pwdNewArr[1];            // 新密码（≥8）
      // ── 💬 交流群（「加入交流群」按钮 + 弹窗）：同样放在全部既有字段之后 ──
      var communityArr = useState(null); var community = communityArr[0]; var setCommunity = communityArr[1]; // {qrcode,wechat}；null=未加载
      var commOpenArr = useState(false); var commOpen = commOpenArr[0]; var setCommOpen = commOpenArr[1];
      // 【自动化】重启倒计时 / 是否已被用户取消(初值按本次 pending 事件的持久化标记,跨刷新生效)
      var restartCancelArr = useState(function () { return autoRestartCancelled((st && st.restart && st.restart.at) || 0); });
      var restartCancelled = restartCancelArr[0]; var setRestartCancelled = restartCancelArr[1];
      var restartCountArr = useState(null); var restartCountdown = restartCountArr[0]; var setRestartCountdown = restartCountArr[1];
      // ── 🔗 登录后自动闭环：连接阶段（运行环境 → bridge 进程 → 设备已在中继注册=online） ──
      // conn 来自 GET /dsh-remote/bridge-status（node 半在返回前会自动补装/拉起/退避重试），
      // 面板据它显示「正在准备运行环境…/正在启动 Bridge…/正在连接中继…/已连接 ✅」，
      // 并用短轮询自动推进到 online —— 用户不需要点按钮、也不需要刷新页面。
      var connArr = useState(null); var conn = connArr[0]; var setConn = connArr[1];
      var copiedDiagArr = useState(false); var copiedDiag = copiedDiagArr[0]; var setCopiedDiag = copiedDiagArr[1];

      // ── 🎁 邀请视图（带新用户换会员）状态：放在全部既有字段之后，保持既有 hook 序号不变 ──
      var invLoadArr = useState(false); var inviteLoading = invLoadArr[0]; var setInviteLoading = invLoadArr[1]; // 记录/规则读取中
      var invErrArr = useState(null); var inviteErr = invErrArr[0]; var setInviteErr = invErrArr[1];             // 记录读取失败原因（≠空记录）
      var invRulesArr = useState(false); var inviteRulesOpen = invRulesArr[0]; var setInviteRulesOpen = invRulesArr[1]; // 活动规则默认折叠
      var invCopyArr = useState(""); var inviteCopied = invCopyArr[0]; var setInviteCopied = invCopyArr[1];      // "" | "code" | "link"（复制成功反馈）
      var invCopyErrArr = useState(null); var inviteCopyErr = invCopyErrArr[0]; var setInviteCopyErr = invCopyErrArr[1]; // 复制失败原因（就近提示）
      // 🎁 邀请收益引导气泡的「已关闭」态（同样追加在末尾，不动既有 hook 序号）。
      // 初值直接读 localStorage：已关闭过就不再出现，不闪一下再消失。
      var tipDismissedArr = useState(inviteTipWasDismissed()); var inviteTipDismissed = tipDismissedArr[0]; var setInviteTipDismissed = tipDismissedArr[1];
      // 🧰 营销入口的「已收纳」态（同样追加在末尾，不动既有 hook 序号）：
      //   初值 = 新键已记住 **或** 老用户早就关过邀请气泡 —— 老键含义不变（仍是「气泡已关」），
      //   只是它同样表达了「用户已经看到并关掉了」，据此把两个营销入口收进「更多」；
      //   老用户不会因为这次改版又被打扰一遍，新用户（没关过）照旧看得见两个入口。
      var mktFoldArr = useState(mktMoreWasFolded() || inviteTipWasDismissed()); var mktFolded = mktFoldArr[0]; var setMktFolded = mktFoldArr[1];
      // 「更多」这一层当前是否展开：纯界面态，不持久化（下次进面板回到收起，主界面保持干净）。
      var moreOpenArr = useState(false); var moreOpen = moreOpenArr[0]; var setMoreOpen = moreOpenArr[1];
      // 🧾 故障上报 / 修复提示词（0.6.12）：全部 hook 追加在末尾，不动既有 hook 序号。
      //   diagView: null=不展开 | "report"=上报（预览+确认） | "fix"=让 DSH 自己修（提示词+回传）
      var diagViewArr = useState(null); var diagView = diagViewArr[0]; var setDiagView = diagViewArr[1];
      var diagBundleArr = useState(null); var diagBundle = diagBundleArr[0]; var setDiagBundle = diagBundleArr[1];
      var diagNoteArr = useState(""); var diagNote = diagNoteArr[0]; var setDiagNote = diagNoteArr[1];
      var diagAttachArr = useState(true); var diagAttachLogs = diagAttachArr[0]; var setDiagAttachLogs = diagAttachArr[1];
      var diagBusyArr = useState(""); var diagBusy = diagBusyArr[0]; var setDiagBusy = diagBusyArr[1];
      var diagMsgArr = useState(null); var diagMsg = diagMsgArr[0]; var setDiagMsg = diagMsgArr[1];
      var fixPromptArr = useState(null); var fixPrompt = fixPromptArr[0]; var setFixPrompt = fixPromptArr[1];
      var fixReportArr = useState(""); var fixReport = fixReportArr[0]; var setFixReport = fixReportArr[1];

      // ── 🧭 面板 IA 重做 + 通知通道（2026-11-07）────────────────────────────────
      // hook 序号铁律：全部追加在**最后一个既有 hook 之后**（见本组件顶部说明）。
      //   · iaModal    当前打开的弹层（null / "mobile" / "channel" / "devices" / "account"）；
      //   · iaChStep   通道弹层里的步骤（list / wecom / wechat / feishu / webhook）；
      //   · imBots*    GET /dsh-remote/im-bots 的**脱敏**视图 + 表单态（secret 永不回显，
      //                所以输入框初值恒为空字符串 = "不修改"）。
      var iaModalArr = useState(null); var iaModal = iaModalArr[0]; var setIaModal = iaModalArr[1];
      var iaChStepArr = useState("list"); var iaChStep = iaChStepArr[0]; var setIaChStep = iaChStepArr[1];
      var imBotsArr = useState(null); var imBots = imBotsArr[0]; var setImBots = imBotsArr[1];
      var imBotsBusyArr = useState(""); var imBotsBusy = imBotsBusyArr[0]; var setImBotsBusy = imBotsBusyArr[1];
      var imBotsMsgArr = useState(null); var imBotsMsg = imBotsMsgArr[0]; var setImBotsMsg = imBotsMsgArr[1];
      var imBotsFieldErrArr = useState({}); var imBotsFieldErr = imBotsFieldErrArr[0]; var setImBotsFieldErr = imBotsFieldErrArr[1];
      var imBotsBotIdArr = useState(""); var imBotsBotId = imBotsBotIdArr[0]; var setImBotsBotId = imBotsBotIdArr[1];
      var imBotsSecretArr = useState(""); var imBotsSecret = imBotsSecretArr[0]; var setImBotsSecret = imBotsSecretArr[1];
      var imBotsChatArr = useState(""); var imBotsChat = imBotsChatArr[0]; var setImBotsChat = imBotsChatArr[1];
      var imBotsUrlArr = useState(""); var imBotsUrl = imBotsUrlArr[0]; var setImBotsUrl = imBotsUrlArr[1];
      var imBotsShowSecretArr = useState(false); var imBotsShowSecret = imBotsShowSecretArr[0]; var setImBotsShowSecret = imBotsShowSecretArr[1];
      // 「转接到哪个会话」：空串 = 跟随当前活跃会话（桥侧默认）。title 一起存，用于回显与保存。
      var imBotsSessionIdArr = useState(""); var imBotsSessionId = imBotsSessionIdArr[0]; var setImBotsSessionId = imBotsSessionIdArr[1];
      var imBotsSessionTitleArr = useState(""); var imBotsSessionTitle = imBotsSessionTitleArr[0]; var setImBotsSessionTitle = imBotsSessionTitleArr[1];
      // 「为什么要填这些」默认折叠（业主：配置页别文字堆砌）
      var imBotsWhyArr = useState(false); var imBotsWhyOpen = imBotsWhyArr[0]; var setImBotsWhyOpen = imBotsWhyArr[1];
      // 从「飞书/钉钉即将支持 → 告诉我，优先支持」跳到反馈视图时带过去的一句引导（独立状态：
      // message 会被面板里各种动作清掉，跨视图的上下文不能押在它身上）。
      var iaFbHintArr = useState(""); var iaFbHint = iaFbHintArr[0]; var setIaFbHint = iaFbHintArr[1];
      // 未登录守卫：为什么弹登录（A4/A5）+ 登录后自动回到哪个流程（"手机访问"登录完继续生成访问码）。
      var iaLoginWhyArr = useState(""); var iaLoginWhy = iaLoginWhyArr[0]; var setIaLoginWhy = iaLoginWhyArr[1];
      var iaAfterLoginArr = useState(""); var iaAfterLogin = iaAfterLoginArr[0]; var setIaAfterLogin = iaAfterLoginArr[1];
      // ── 钉钉 / 飞书（2026-11-08）：与 wecom 并列的两条通道 ──
      var imDingIdArr = useState(""); var imDingId = imDingIdArr[0]; var setImDingId = imDingIdArr[1];
      var imDingSecretArr = useState(""); var imDingSecret = imDingSecretArr[0]; var setImDingSecret = imDingSecretArr[1];
      var imDingRobotArr = useState(""); var imDingRobot = imDingRobotArr[0]; var setImDingRobot = imDingRobotArr[1];
      // 钉钉扫码一键创建（2026-11-08，委托桥侧持久化授权）：本地只留等待态/链接/剩余时间；手动配置默认折叠
      var imDingAuthArr = useState(null); var imDingAuth = imDingAuthArr[0]; var setImDingAuth = imDingAuthArr[1];
      var imDingManualArr = useState(false); var imDingManual = imDingManualArr[0]; var setImDingManual = imDingManualArr[1];
      var imFeishuAppIdArr = useState(""); var imFeishuAppId = imFeishuAppIdArr[0]; var setImFeishuAppId = imFeishuAppIdArr[1];
      var imFeishuSecretArr = useState(""); var imFeishuSecret = imFeishuSecretArr[0]; var setImFeishuSecret = imFeishuSecretArr[1];
      var imFeishuRecvArr = useState(""); var imFeishuRecv = imFeishuRecvArr[0]; var setImFeishuRecv = imFeishuRecvArr[1];
      var imFeishuTypeArr = useState("open_id"); var imFeishuType = imFeishuTypeArr[0]; var setImFeishuType = imFeishuTypeArr[1];
      // 平台级消息/错误/忙碌（与 wecom 的 imBotsMsg 分开：切平台时不会串台）
      var imPlatMsgArr = useState(null); var imPlatMsg = imPlatMsgArr[0]; var setImPlatMsg = imPlatMsgArr[1];   // {kind,text}
      var imPlatErrArr = useState({}); var imPlatErr = imPlatErrArr[0]; var setImPlatErr = imPlatErrArr[1];     // {field: msg}
      var imPlatBusyArr = useState(""); var imPlatBusy = imPlatBusyArr[0]; var setImPlatBusy = imPlatBusyArr[1]; // ""|"save"|"test"|"deps"
      // 飞书 SDK 依赖（按需下载）：installed/version/phase/lastError
      var imDepsArr = useState(null); var imDeps = imDepsArr[0]; var setImDeps = imDepsArr[1];
      var imFeishuWizardArr = useState(false); var imFeishuWizard = imFeishuWizardArr[0]; var setImFeishuWizard = imFeishuWizardArr[1];
      var appPairArr = useState(null); var appPair = appPairArr[0]; var setAppPair = appPairArr[1];
      useEffect(function () {
        if (iaModal !== "mobile") setAppPair(null);
      }, [iaModal]);

      /** 读通道配置（GET 只回脱敏视图：botId/hasSecret/url/targetChatId + 桥写的状态）。 */
      function loadImBots() {
        return api("/dsh-remote/im-bots").then(function (b) {
          setImBots(b && typeof b === "object" ? b : null);
          return b;
        }).catch(function () {
          setImBots(null);   // 读不到 = 未配置（入口卡显示「未配置」）；进弹层点保存会拿到真实错误
          return null;
        });
      }
      // 挂载即读一次：入口格「通道」卡要显示当前状态；失败静默（下次打开弹层会重读）。
      useEffect(function () { loadImBots(); }, []);

      // 弹层的键盘/焦点契约（UX 检索：modal focus trap / Esc / focus return）：
      //   · Esc 关闭；Tab / Shift+Tab 在弹层内循环（焦点绝不跑到背后的页面上）；
      //   · 关闭后焦点回到打开前的元素（document.activeElement 快照）；
      //   · 任何一步失败都吞掉 —— 弹层本身是纯 DOM，不依赖这些逻辑也能用。
      useEffect(function () {
        if (!iaModal) return undefined;
        var prev = null;
        try { prev = document.activeElement || null; } catch (e0) { prev = null; }
        var onKey = function (ev) {
          try {
            if (!ev) return;
            if (ev.key === "Escape" || ev.keyCode === 27) {
              if (ev.stopPropagation) ev.stopPropagation();
              setIaModal(null);
              return;
            }
            if (ev.key !== "Tab") return;
            var dlg = null;
            try { dlg = document.querySelector(".dru-ia-dialog"); } catch (e1) { dlg = null; }
            if (!dlg || typeof dlg.querySelectorAll !== "function") return;
            var list = dlg.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
            var items = [];
            for (var i = 0; i < list.length; i++) {
              try { if (list[i] && list[i].offsetParent !== null) items.push(list[i]); } catch (e2) { /* 忽略 */ }
            }
            if (!items.length) return;
            var first = items[0], last = items[items.length - 1];
            var act = document.activeElement;
            if (ev.shiftKey) {
              if (act === first || !dlg.contains || !dlg.contains(act)) { ev.preventDefault(); try { last.focus(); } catch (e3) { /* 忽略 */ } }
            } else if (act === last) {
              ev.preventDefault();
              try { first.focus(); } catch (e4) { /* 忽略 */ }
            }
          } catch (e5) { /* 键盘逻辑失败不影响弹层使用 */ }
        };
        try { document.addEventListener("keydown", onKey, true); } catch (e6) { /* 忽略 */ }
        var t = null;
        try {
          t = setTimeout(function () {
            try {
              var dlg = document.querySelector(".dru-ia-dialog");
              if (!dlg || typeof dlg.querySelector !== "function") return;
              var el = dlg.querySelector(".dru-ia-dialog-body input, .dru-ia-dialog-body button, .dru-ia-dialog-x");
              if (el && el.focus) el.focus();
            } catch (e7) { /* 忽略 */ }
          }, 0);
        } catch (e8) { t = null; }
        return function () {
          try { if (t !== null) clearTimeout(t); } catch (e9) { /* 忽略 */ }
          try { document.removeEventListener("keydown", onKey, true); } catch (e10) { /* 忽略 */ }
          try { if (prev && prev.focus) prev.focus(); } catch (e11) { /* 忽略 */ }
        };
      }, [iaModal]);

      /** 表单 → 契约 payload（空 secret 不传 = 保留已保存的 secret；空 targetChatId = 不设置）。 */
      function imBotsFormPayload() {
        var wecom = { enabled: true, botId: String(imBotsBotId || "").trim() };
        var sec = String(imBotsSecret || "").trim();
        if (sec) wecom.secret = sec;
        wecom.targetChatId = String(imBotsChat || "").trim();
        // 会话可选绑定：空串 = 跟随当前活跃会话（服务端会同时清掉 sessionTitle）
        wecom.sessionId = String(imBotsSessionId || "").trim();
        wecom.sessionTitle = wecom.sessionId ? String(imBotsSessionTitle || "").trim() : "";
        var u = String(imBotsUrl || "").trim();
        if (u) wecom.url = u;
        return wecom;
      }
      /** 节点半的稳定错误码 → 就近字段错误（有码就用码，没码就整体提示；绝不猜）。 */
      function imBotsFieldErrorsOf(code, message) {
        var e = {};
        var text = message || "";
        if (code === "invalid_bot_id") e.botId = text || "Bot ID 格式不对：应形如 aibxxxxxxxx";
        else if (code === "missing_secret") e.secret = text || "请填写 Secret";
        else if (code === "invalid_url") e.url = text || "服务地址必须以 http:// 或 https:// 开头";
        else if (code === "invalid_target_chat_id") e.chat = text || "接收会话 ID 太长";
        else if (code === "invalid_session_id") e.session = text || "会话 ID 太长";
        return e;
      }
      /** 保存（PUT）；testAfter=true 时走 POST /test（= 保存后等桥连接，最多 10s）。 */
      function saveImBots(testAfter) {
        if (imBotsBusy !== "") return undefined;
        setImBotsBusy(testAfter ? "test" : "save");
        setImBotsMsg(null);
        setImBotsFieldErr({});
        var payload = { wecom: imBotsFormPayload() };
        var path = testAfter ? "/dsh-remote/im-bots/test" : "/dsh-remote/im-bots";
        var opts = {
          method: testAfter ? "POST" : "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        };
        return api(path, opts, testAfter ? 15000 : 10000).then(function (b) {
          if (testAfter && b && b.connected) {
            setImBotsMsg({ kind: "ok", text: "已连接：企业微信机器人可以接收消息了。" + (b.authenticated ? "" : "（通道已连通，鉴权稍后完成）") });
          } else {
            setImBotsMsg({ kind: "ok", text: testAfter ? "配置已保存。" : "已保存。" });
          }
          return loadImBots();
        }).catch(function (e) {
          var body = (e && e.body) || {};
          var code = String(body.error || "");
          var text = String(body.message || (e && e.message) || "操作失败");
          if (code === "missing_secret" || code === "invalid_bot_id" || code === "invalid_url" || code === "invalid_target_chat_id") {
            setImBotsFieldErr(imBotsFieldErrorsOf(code, text));
            setImBotsMsg({ kind: "err", text: text });
          } else if (code === "connect_failed") {
            setImBotsMsg({ kind: "err", text: "连接失败：" + (body.lastError || text) });
          } else if (code === "timeout") {
            setImBotsMsg({ kind: "warn", text: text });
          } else {
            setImBotsMsg({ kind: "err", text: text });
          }
          return null;
        }).finally(function () { setImBotsBusy(""); });
      }
      /** 「测试」= 用**已保存**配置重连并等结果（不重写配置；想改字段请先「保存」/「保存并连接」）。 */
      /** 「发送预览卡片」= 给绑定的企微会话发一张**演示用**审批卡（按钮不会真的执行）。
       *  触发方式：PUT 一个更大的 wecom.previewCardAt（桥监听这个时间戳）；**必须带上表单里的
       *  全部既有字段**，否则 PUT 的覆盖写会把 botId/secret/会话绑定一起冲掉。
       *  空 secret 仍表示"不修改"，所以只在用户填了新 Secret 时才提交 secret。 */
      function sendPreviewCard() {
        if (imBotsBusy !== "") return undefined;
        setImBotsBusy("preview");
        setImBotsMsg(null);
        setImBotsFieldErr({});
        var payload = { wecom: imBotsFormPayload() };
        // 桥只认"值变大"：同一毫秒连点两次也要保证严格递增（否则第二次点了没反应，用户以为坏了）。
        var prevAt = Number((imBots && imBots.wecom && imBots.wecom.previewCardAt) || 0);
        payload.wecom.previewCardAt = Math.max(Date.now(), prevAt + 1);
        return api("/dsh-remote/im-bots", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        }, 10000).then(function () {
          setImBotsMsg({ kind: "ok", text: "已发送预览卡片，去企业微信看看" });
          return loadImBots();   // 拉回 status.wecom.lastPreviewCardAt → 显示「上次预览：HH:MM」
        }).catch(function (e) {
          var body = (e && e.body) || {};
          var code = String(body.error || "");
          var text = String(body.message || (e && e.message) || "发送失败");
          if (code === "invalid_preview_card_at") setImBotsMsg({ kind: "err", text: text });
          else setImBotsMsg({ kind: code === "timeout" ? "warn" : "err", text: "发送失败：" + text });
          return null;
        }).finally(function () { setImBotsBusy(""); });
      }

      function testImBots() {
        if (imBotsBusy !== "") return undefined;
        setImBotsBusy("test");
        setImBotsMsg(null);
        return api("/dsh-remote/im-bots/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) }, 15000)
          .then(function (b) {
            if (b && b.connected) setImBotsMsg({ kind: "ok", text: "已连接" + (b.authenticated ? "（鉴权通过）" : "") + "。" });
            else setImBotsMsg({ kind: "ok", text: "通道已就绪。" });
            return loadImBots();
          })
          .catch(function (e) {
            var body = (e && e.body) || {};
            var code = String(body.error || "");
            var text = String(body.message || (e && e.message) || "测试失败");
            setImBotsMsg({ kind: code === "timeout" ? "warn" : "err", text: code === "connect_failed" ? "连接失败：" + (body.lastError || text) : text });
            return null;
          })
          .finally(function () { setImBotsBusy(""); });
      }

      /**
       * 拉全量状态。quiet=true：**不占用忙碌态**（用于"登录后异步补状态"——
       * 业主实测登录 7~8 秒的体验里，按钮一直转圈是主因之一；这里让按钮只反映登录请求本身）。
       */
      var refresh = useCallback(function (quiet) {
        if (!quiet) setBusy("status");
        var t0 = netNow();   // 📶 延迟采样点①：打开面板时这一次 /status（既有请求，不新增）
        api("/dsh-remote/status").then(function (body) {
          noteRtt(netNow() - t0);   // 先记样本再 setSt —— 这一次的延迟当轮就能显示出来
          setSt(body);
          setMode(body && body.config && body.config.mode === "local" ? "local" : "saas");
          setMessage(null);
        }).catch(function (e) { setMessage({ kind: "err", text: "读取状态失败: " + e.message }); })
          .finally(function () { if (!quiet) setBusy(""); });
      }, []);

      /** 后台静默补状态（不置忙碌、失败静默）——登录成功后用它把衍生信息补上。 */
      var refreshQuiet = function () {
        try { refresh(true); } catch (e) { /* 忽略 */ }
      };

      function loadCaptcha(kind) {
        var setCap = kind === "login" ? setLcap : setRcap;
        setCap({ id: null, svg: '<span class="dru-hint">加载中</span>' });
        fetch("/dsh-remote/captcha").then(function (r) {
          return r.text().then(function (text) {
            if (!r.ok) throw new Error("http " + r.status);
            var body = null; try { body = JSON.parse(text); } catch (e) { body = null; }
            if (body && body.captcha_id) setCap({ id: body.captcha_id, svg: body.svg || "" });
            else if (body && body.svg) setCap({ id: null, svg: body.svg });
            else setCap({ id: null, svg: null });
          });
        }).catch(function () { setCap({ id: null, svg: null }); });
      }

      var loggedIn = !!(st && st.config && (st.config.phone || st.config.hasLocalKey));
      var serviceRunning = !!(st && st.service && st.service.running);
      // 0.6.2：运行环境是否就绪 + launchd 是否处于崩溃循环（入口脚本缺失导致的 KeepAlive 重拉）。
      // 旧版把「作业在 launchd 里但进程秒退」显示成「运行中」，用户完全看不出问题在哪。
      var serviceRuntimeReady = !(st && st.service && st.service.runtimeReady === false);
      var serviceLaunchd = (st && st.service && st.service.launchd) || {};
      var serviceCrashing = !!serviceLaunchd.crashing;
      var serviceStateText = !st ? "查询中…"
        : serviceRunning ? "运行中"
        : serviceCrashing ? "启动失败（已自动转入修复）"
        : !serviceRuntimeReady ? "运行环境安装中…"
        : "已停止";
      // 是否需要重启 DeepSeek harness（首次安装/在线更新后置顶提醒 + 底部常驻按钮）
      var restartInfo = (st && st.restart) || {};
      // 桌面端「暫存插件更新」：新版本已下载，退出应用后由 bridge 自动安装（见 dsh-bridge 的 applier）
      var desktopUpdatePending = (st && st.desktopUpdatePending) || null;
      var restartPending = !!restartInfo.pending;
      // 宿主形态（node 半下发）：桌面端（Electron）Host 由桌面应用托管，重启这个动作
      // 在那边**做不到也不该做**（强行退出会弹原生致命错误）。面板据此：
      //   ① 不自动倒计时重启；② 桌面端只提示「刷新页面即可」，不引导重启/重开应用（2026-10-17）。
      // 旧版 host 的响应里没有该字段 → false，行为与改动前完全一致。
      // 🔴 2026-10-11 修：node 半把该字段下在 **connect** 里（`connect.desktopHost`），
      // 这里以前读顶层 `st.desktopHost` → **永远 false** → 桌面端被当成 Web 版：
      // 面板照样摆「立即重启」按钮、照样走倒计时自动重启那条路（用户实测"装插件时窗口被突兀关掉"）。
      // 兼容两种位置，桌面端的"不自动重启/只提示用户自己重启"这才真正生效。
      var desktopHost = !!(st && (st.desktopHost || (st.connect && st.connect.desktopHost)));
      // kind === "refresh" = 插件文件在运行中被改写(装完/更新完),只需刷新页面;
      // 其余情况(极为罕见)才提重启 dsh web。
      var isRefreshOnly = restartPending && restartInfo.kind === "refresh";
      // 【0.6.18】kind === "restart" = **在线更新已完成、必须重启 dsh web 才生效**（宿主在
      // runOnlineUpdate 成功收尾时写的）。它与 refresh 是两种不同动作，文案与主按钮必须一一对应
      // （混用就会出现"文案说刷新、状态其实是重启"这种自相矛盾）。
      // 🔴 这一种**绝不自动倒计时重启**：在线更新的收尾时刻，用户很可能正在一段会话中间 ——
      //    15 秒后替他把 dsh web 杀掉，正是代码里反复强调的"不能替他做的决定"。
      //    所以这里只给**强提醒 + 主按钮「立即重启」**，什么时候重启由他点。
      var isRestartHard = restartPending && restartInfo.kind === "restart";
      // 连接阶段（node 半下发）：轮询拿到的新鲜结果优先，其次用 /status 里带的那一份；
      // 旧版 host（响应里没有 connect 字段）→ 回退到原来的 service.running 文案（行为不变）。
      var connInfo = conn || (st && st.connect) || null;
      var connPhase = (connInfo && connInfo.phase) || "";
      var connOnline = connPhase === "online";
      var connText = (connInfo && connInfo.text) || "";
      var connError = connInfo && connInfo.error ? connInfo.error : null;
      // 账号标识（掩码手机号）：登录成功/换账号时变化 → 触发上方的重取 effect（比布尔 loggedIn 更敏感）
      var phoneKey = (st && st.config && st.config.phone) || "";
      var launchdPid = st && st.service && st.service.launchd && st.service.launchd.pid;

      // 已登录(SaaS)→ 拉我的信息/配额/公共配置
      useEffect(function () {
        if (!(st && st.config && st.config.phone)) return;
        api("/dsh-remote/account").then(function (b) { if (b && b.ok) setAccount(b.account); }).catch(function () {});
        api("/dsh-remote/quota").then(function (b) { if (b && b.ok) setQuota(b.quota); }).catch(function () {});
        api("/dsh-remote/remote-url").then(function (b) { if (b && b.ok && b.publicConfig) setPub(b.publicConfig); }).catch(function () {});
      }, [st && st.config && st.config.phone]);

      useEffect(function () { refresh(); }, [refresh]);

      // 交流群二维码(后台上传即可展示;未配置 → community.qrcode 为空,入口不出现)
      useEffect(function () {
        var alive = true;
        loadCommunity().then(function (d) { if (alive) setCommunity(d); });
        return function () { alive = false; };
      }, []);
      useEffect(function () {
        // 展开「忘记密码」重置表单时不用预载登录表单验证码（收起的 reset 表单用独立 pwdCap）
        if (st !== null && !loggedIn && mode === "saas" && authTab === "login" && !pwdOpen && !lcap) loadCaptcha("login");
      }, [st, loggedIn, mode, authTab, pwdOpen, lcap]);

      // ── 📱 远程访问卡：常量 / 轮询 / 一次性访问密钥 / 已授权设备 ─────────────────
      var KEY_AUTO_REFRESH_MS = 25000;  // 停留栏目时约每 25s 自动轮换一把新的一次性密钥（防已用/过期）
      var STATUS_POLL_MS = 30000;       // 连接状态行轮询间隔(审计降频:原 5s→30s;页面隐藏时暂停)

      /** 轻量状态轮询：只更新 st，不改 mode（mode 由用户 Tab 选择决定，避免轮询把自建/云端来回切）。 */
      function pollStatus() {
        if (document.hidden) return; // 页面隐藏时不空转(审计:降低请求频率)
        var t0 = netNow();           // 📶 延迟采样点②：面板停留期间的周期心跳（30s 一次，既有请求）
        api("/dsh-remote/status").then(function (body) {
          noteRtt(netNow() - t0);
          if (!body || !body.ok) return;
          setSt(body);
        }).catch(function () {});
      }

      // 时间工具（兼容 epoch 毫秒 / ISO 字符串 / 数字字符串）
      function toMs(ts) {
        if (ts === null || ts === undefined || ts === "") return 0;
        var n = Number(ts);
        if (String(ts).trim() !== "" && isFinite(n)) return n;
        var d = new Date(ts);
        return isNaN(d.getTime()) ? 0 : d.getTime();
      }
      function pad2(n) { return String(n).padStart(2, "0"); }
      function fmtClock(ts) {
        var ms = toMs(ts);
        if (!ms) return "--:--:--";
        var d = new Date(ms);
        if (isNaN(d.getTime())) return "--:--:--";
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
      }
      function fmtRemain(ms) {
        var s = Math.max(0, Math.floor((ms || 0) / 1000));
        var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
        return (h > 0 ? pad2(h) + ":" : "") + pad2(m) + ":" + pad2(sec);
      }
      function fmtDT(ts) {
        var ms = toMs(ts);
        if (!ms) return "—";
        var d = new Date(ms);
        if (isNaN(d.getTime())) return "—";
        return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
      }

      /**
       * 创建（或刷新）一次性访问密钥：GET /dsh-remote/access-key（node 半转发企业端 /api/auth-key）。
       * 失败自愈：中继未就绪类失败（node 半 retryable / 网络 / 5xx）按退避自动重试，
       * 见「登录后首次加载自愈」——首次安装立即登录时不再需要手动刷新页面。
       */
      function loadAccessKey() {
        if (akeyInFlight.v) return;
        // 登录前不请求企业端（避免 401/404 噪音）；由账号登录成功后触发
        if (!(st && st.config && st.config.phone)) {
          setAkeyMsg(null);
          cancelAkeyRetry();
          return;
        }
        akeyInFlight.v = true;
        setAkeyBusy(true);
        api("/dsh-remote/access-key").then(function (b) {
          if (!b || !b.ok) {
            var why = (b && (b.error || (b.body && b.body.error))) || "未知错误";
            var e = new Error(why); e.body = b || null;
            throw e;
          }
          // 契约容错：url 必须有；qr_data_url 取不到时仍展示链接/复制/直接打开
          if (!b.url) {
            setAkeyMsg({ kind: "err", text: "获取一次性访问地址失败：企业端未返回可用链接" });
            return;
          }
          setAkey({
            url: b.url || "",
            key: b.key != null ? b.key : null,
            expires_at: b.expires_at != null ? b.expires_at : null,
            ttl_ms: b.ttl_ms != null ? b.ttl_ms : null,
            qr_data_url: b.qr_data_url != null ? b.qr_data_url : null
          });
          setAkeyMsg(null);
          akeyRetry.attempt = 0;
        }).catch(function (e) {
          var text = "获取一次性访问地址失败：" + e.message;
          if (retryableFail(e) && akeyRetry.attempt < LOGIN_LOAD_RETRY_MS.length) {
            scheduleAkeyRetry(text);
            return;
          }
          // 自动重试额度用尽（或不该重试）→ 红字 + 「立即重试」入口，不让用户只能刷新页面
          setAkeyMsg({ kind: "err", text: text, retry: retryAkeyManually });
        }).finally(function () { akeyInFlight.v = false; setAkeyBusy(false); });
      }

      function loadAppPair() {
        if (appPair && appPair.busy) return;
        var pending = { busy: true, phone: phoneKey };
        setAppPair(pending);
        post("/dsh-remote/app-pair", {}).then(function (data) {
          if (!data || !data.ok || !/^data:image\/svg\+xml;base64,/.test(data.qr) || !(data.expires > Date.now())) {
            throw new Error("请更新并重启电脑端远程服务，或扫码登录网页版后手动解锁。");
          }
          setAppPair(function (current) {
            return current === pending ? { qr: data.qr, expires: data.expires, phone: phoneKey } : current;
          });
        }).catch(function (e) {
          setAppPair(function (current) {
            return current === pending ? { error: e.message || "生成失败，请重试。", phone: phoneKey } : current;
          });
        });
      }

      var copyKeyUrl = function () {
        if (!(akey && akey.url)) return;
        // 统一走 copyText：剪贴板不可用（http 非安全上下文）时退回 execCommand；都失败就给一句人话
        copyText(akey.url).then(function (done) {
          if (!done) {
            setAkeyMsg({ kind: "err", text: "复制失败：浏览器可能限制了剪贴板权限，请手动选中上面的链接复制。" });
            return;
          }
          setCopiedKey(true);
          later(function () { setCopiedKey(false); }, 2000);
        });
      };
      /** 「直接打开」：浏览器新标签打开一次性访问地址（打开即扫码/点击进入）。 */
      var openKeyUrl = function () {
        if (!(akey && akey.url)) return;
        try { window.open(akey.url, "_blank", "noopener"); } catch (e) {}
      };

      /** 加载已授权设备列表：GET /dsh-remote/mobile-sessions（失败同上：可重试类自动重试）。 */
      function loadDevices() {
        if (devInFlight.v || devBusy !== "") return;
        devInFlight.v = true;
        setDevBusy("list");
        api("/dsh-remote/mobile-sessions").then(function (b) {
          if (!b || !b.ok) throw new Error((b && b.error) || "加载已授权设备失败");
          setDevSessions(Array.isArray(b.sessions) ? b.sessions : []);
          setDevMsg(null);
          devRetry.attempt = 0;
        }).catch(function (e) {
          var text = "加载已授权设备失败：" + e.message;
          if (retryableFail(e) && devRetry.attempt < LOGIN_LOAD_RETRY_MS.length) {
            scheduleDevRetry(text);
            return;
          }
          setDevMsg({ kind: "err", text: text, retry: retryDevicesManually });
        }).finally(function () { devInFlight.v = false; setDevBusy(""); });
      }
      /** 手动重试（红字旁的「重试」按钮）：重置退避计数后立即重新拉取。 */
      var retryAkeyManually = function () {
        cancelAkeyRetry();
        akeyRetry.attempt = 0;
        setAkeyMsg(null);
        loadAccessKey();
      };
      var retryDevicesManually = function () {
        cancelDevRetry();
        devRetry.attempt = 0;
        setDevMsg(null);
        loadDevices();
      };
      /** 定时重试一次性访问密钥（黄字提示 + 退避；成功时由 loadAccessKey 清掉提示）。 */
      function scheduleAkeyRetry(why) {
        cancelAkeyRetry();
        var wait = LOGIN_LOAD_RETRY_MS[akeyRetry.attempt] || LOGIN_LOAD_RETRY_MS[LOGIN_LOAD_RETRY_MS.length - 1];
        akeyRetry.attempt += 1;
        setAkeyMsg({
          kind: "warn",
          text: "中继连接尚未就绪，" + Math.round(wait / 1000) + " 秒后自动重试（第 " + akeyRetry.attempt + "/" + LOGIN_LOAD_RETRY_MS.length + " 次）：" + why,
          retry: retryAkeyManually
        });
        akeyRetry.timer = later(function () {
          akeyRetry.timer = null;
          loadAccessKey(); // 在途标记由上一个请求的 finally 释放，退避窗口内用户也可手动刷新
        }, wait);
      }
      /** 定时重试已授权设备列表（同上）。 */
      function scheduleDevRetry(why) {
        cancelDevRetry();
        var wait = LOGIN_LOAD_RETRY_MS[devRetry.attempt] || LOGIN_LOAD_RETRY_MS[LOGIN_LOAD_RETRY_MS.length - 1];
        devRetry.attempt += 1;
        setDevMsg({
          kind: "warn",
          text: "中继连接尚未就绪，" + Math.round(wait / 1000) + " 秒后自动重试（第 " + devRetry.attempt + "/" + LOGIN_LOAD_RETRY_MS.length + " 次）：" + why,
          retry: retryDevicesManually
        });
        devRetry.timer = later(function () {
          devRetry.timer = null;
          loadDevices();
        }, wait);
      }
      /** 操作（取消配对/删除记录/清理已解绑）成功后静默重拉列表，覆盖行内状态。 */
      function refreshDeviceList() {
        api("/dsh-remote/mobile-sessions").then(function (b) {
          if (b && b.ok) setDevSessions(Array.isArray(b.sessions) ? b.sessions : []);
        }).catch(function () {});
      }

      var toggleDevices = function () {
        var next = !devOpen;
        setDevOpen(next);
        if (next && devSessions === null && devBusy === "") loadDevices();
        if (!next) { setArmedDev(null); setArmedDel(null); setPurgeArmed(false); }
      };

      /** 取消配对：先点一次进入确认态，再点一次才 POST revoke（同 SelfManageCard 二次确认风格）。 */
      var doRevokeDevice = function (id) {
        if (!id) return;
        if (armedDev !== id) { setArmedDev(id); setArmedDel(null); setPurgeArmed(false); return; }
        setDevBusy("revoke:" + id);
        post("/dsh-remote/mobile-sessions/revoke", { id: id }).then(function (b) {
          if (!b || !b.ok) throw new Error((b && (b.error || (b.body && b.body.error))) || "取消失败");
          setArmedDev(null);
          setDevMsg({ kind: "ok", text: "已取消，对方需重新扫码/登录" });
          refreshDeviceList();
        }).catch(function (e) {
          setArmedDev(null);
          setDevMsg({ kind: "err", text: "取消配对失败：" + e.message });
        }).finally(function () { setDevBusy(""); });
      };

      /**
       * 删除设备记录：任意行（含已取消/历史）都可用，整行删除并拉黑 jti——
       * DELETE /dsh-remote/mobile-sessions/delete（body {id} → 企业端 DELETE /api/mobile-sessions/:id）。
       * 先点一次进入确认态，再点一次才发请求。
       */
      var doDeleteDevice = function (id) {
        if (!id) return;
        if (armedDel !== id) { setArmedDel(id); setArmedDev(null); setPurgeArmed(false); return; }
        setDevBusy("delete:" + id);
        api("/dsh-remote/mobile-sessions/delete", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: id })
        }).then(function (b) {
          if (!b || !b.ok) throw new Error((b && (b.error || (b.body && b.body.error))) || "删除失败");
          setArmedDel(null);
          setDevMsg({ kind: "ok", text: "已删除该设备的记录" });
          refreshDeviceList();
        }).catch(function (e) {
          setArmedDel(null);
          setDevMsg({ kind: "err", text: "删除记录失败：" + e.message });
        }).finally(function () { setDevBusy(""); });
      };

      /**
       * 清理已解绑：删除本人全部 revoked 行——POST /dsh-remote/mobile-sessions/purge（企业端 purge）。
       * 先点一次进入确认态，再点一次才发请求；成功后刷新列表并提示清理条数。
       */
      var doPurgeDevices = function () {
        if (!purgeArmed) { setPurgeArmed(true); setArmedDev(null); setArmedDel(null); return; }
        setDevBusy("purge");
        post("/dsh-remote/mobile-sessions/purge", {}).then(function (b) {
          if (!b || !b.ok) throw new Error((b && (b.error || (b.body && b.body.error))) || "清理失败");
          setPurgeArmed(false);
          var n = b.removed != null ? Number(b.removed) : 0;
          setDevMsg({ kind: "ok", text: n > 0 ? ("已清理 " + n + " 条已解绑记录") : "已清理全部已解绑记录" });
          refreshDeviceList();
        }).catch(function (e) {
          setPurgeArmed(false);
          setDevMsg({ kind: "err", text: "清理失败：" + e.message });
        }).finally(function () { setDevBusy(""); });
      };

      /** 升级/续费带登录态打开：取一次性访问 url，改写为 /app/promo?auth=… 后在手机端进入续费页。 */
      var openUpgradeAuth = function () {
        setBusy("upgrade");
        api("/dsh-remote/access-key").then(function (b) {
          if (!b || !b.ok || !b.url) throw new Error((b && b.error) || "生成访问链接失败");
          var promo = promoUrlOf(b.url);
          try { window.open(promo, "_blank", "noopener"); } catch (e2) {}
          setMsg("ok", "✅ 升级/续费页已在新标签页打开（带登录态）");
        }).catch(function (e) {
          setMsg("err", "打开升级/续费页失败：" + e.message);
        }).finally(function () { setBusy(""); });
      };

      // 停留主视图（home）时：轮询连接状态(15s,审计降频) + 每秒刷新倒计时;隐藏暂停、回前台立即刷新
      useEffect(function () {
        if (view !== "home") return;
        var pollIv = setInterval(function () { pollStatus(); }, STATUS_POLL_MS);
        var tickIv = setInterval(function () { setNowTick(Date.now()); }, 1000);
        var visFn = function () { if (!document.hidden) pollStatus(); };
        document.addEventListener("visibilitychange", visFn);
        return function () {
          clearInterval(pollIv);
          clearInterval(tickIv);
          document.removeEventListener("visibilitychange", visFn);
        };
      }, [view]);

      // 已登录云端主视图停留期间：打开即取一把新 key + 已授权设备；之后每 ~25s 自动轮换
      // （未登录不轮询，避免 401 空转；离开栏目/切视图/退出登录即清理定时器）
      //
      // 依赖里带上「账号」与「bridge 运行态」：登录成功（含换账号）与 bridge 拉起/重启后立即重取，
      // 首次安装后立即登录不再需要手动刷新页面；失败重试由 loadAccessKey/loadDevices 内部退避处理。
      useEffect(function () {
        if (view !== "home" || mode !== "saas" || !loggedIn) return undefined;
        cancelAkeyRetry(); cancelDevRetry();
        akeyRetry.attempt = 0; devRetry.attempt = 0;
        // 【0.7.10】设备还没连上就先不签发二维码/链接（见 canShowAccessKey 的长注释）：
        // 生产里 100 人反复取 key（最高 205 次）而 bridge 从未注册 —— 每次刷新/重试都在给自己
        // 签一把「扫了也进不去」的新密钥。连上那一刻由 pollConnect() 自动补取，用户无需刷新。
        // 旧 node 半没有 connect 字段时 canShowAccessKey → true，行为与改动前完全一致。
        if (canShowAccessKey(conn || (st && st.connect) || null)) loadAccessKey();
        else setAkey(null);
        // 已授权设备列表照旧拉：它同时也是「手机有没有登录过」的唯一证据（激活引导据此收尾）。
        loadDevices();
        var rotateIv = setInterval(function () {
          // 轮换同理：非 online 阶段不签发（connPhaseRef 由 pollConnect 维护，不依赖渲染闭包）
          if (!connPhaseRef.v || connPhaseRef.v === "online") loadAccessKey();
        }, KEY_AUTO_REFRESH_MS);
        return function () {
          clearInterval(rotateIv);
          setAppPair(null);
          cancelAkeyRetry();
          cancelDevRetry();
        };
      }, [view, mode, loggedIn, phoneKey, serviceRunning]);

      // ── 匿名装机统计（面板打开） ──────────────────────────────────────────────
      // 只上报「面板被打开过」这一个事件名（node 半每进程去重、DSH_REMOTE_TELEMETRY=0 直接丢弃）；
      // 不含任何账号、手机号、设备指纹、会话内容或文件内容——隐私边界见 docs/telemetry.md。
      useEffect(function () {
        if (panelOpenedSent) return undefined;
        panelOpenedSent = true;
        post("/dsh-remote/telemetry/panel-opened", {}).catch(function () { /* 静默：统计失败绝不影响面板 */ });
        return undefined;
      }, []);

      // ── 登录后自动闭环（0.6.4）：连接阶段短轮询 ──────────────────────────────
      // 登录成功（含从别处已登录、被面板读到）后立刻开始推进连接，之后自调度：
      //   非 online → 2.5s 一次（阶段自动前进，用户零操作）；online → 15s 一次（退避，只做保活/新设备发现）。
      // 页面隐藏时 pollConnect 直接返回（不空转），回前台由 visibilitychange 立即补一次。
      // 依赖里只有「视图/模式/登录态」：阶段变化不重建定时器，避免每次推进都多发一次请求。
      useEffect(function () {
        if (view !== "home" || mode !== "saas" || !loggedIn) return undefined;
        var stopped = false;
        var timer = null;
        var tick = function () {
          if (stopped) return;
          clearLater(timer);
          timer = later(function () {
            timer = null;
            tick();
          }, connPhaseRef.v === "online" ? CONN_POLL_SLOW_MS : CONN_POLL_FAST_MS);
          pollConnect();
        };
        var onVisible = function () { if (!document.hidden && !stopped) pollConnect(); };
        try { document.addEventListener("visibilitychange", onVisible); } catch (e) { /* 环境无 document */ }
        if (!document.hidden) { pollConnect(); tick(); }
        return function () {
          stopped = true;
          clearLater(timer);
          try { document.removeEventListener("visibilitychange", onVisible); } catch (e) { /* 忽略 */ }
        };
      }, [view, mode, loggedIn]);

      // 🔒 微信机器人通道的登录门**兜底**（防御式）：第三个 tab 只在已登录时渲染，正常路径下
      // view 不可能停在 "wechat" 而人已登出。但会话可能**在微信 tab 开着的时候过期**（换账号/
      // 被踢下线/退出登录）—— 此时既不能继续渲染微信内容，更不能把用户丢在一个空面板上：
      // 立刻把 view 复位回 home（登录/账号卡就在那里）。
      // ⚠️ 必须是无条件调用的 hook（hook 序号稳定），所以判断写在回调里，不能围着它加 if。
      // 同一帧的兜底还有底部的 view 分派：signed-out 时它**直接渲染 home**，不会先闪一帧空白。
      useEffect(function () {
        // IA 重做（2026-11-07）：不再有 "wechat" 视图（微信通道搬进「通知与消息通道」弹层）——
        // 这里只做**视角兜底**：任何不在白名单里的 view（例如旧代码/外部残留）一律回 home，
        // 绝不让面板停在空视图上。保留这条 effect 也保证 hook 序号不变。
        if (view !== "home" && view !== "feedback" && view !== "invite") setView("home");
      }, [view]);

      /**
       * 连接阶段轮询：GET /dsh-remote/bridge-status（node 半在返回前自动补装运行环境 / 拉起 bridge /
       * 清理卡死标记，并自带退避），面板据此自动推进「准备运行环境 → 启动 Bridge → 连接中继 → 已连接」。
       * 关键点：
       *   - document.hidden 时完全不发请求（后台标签页不空转）；回前台由 visibilitychange 立即补一次；
       *   - 阶段推进到 online 时自动重取二维码与已授权设备列表 —— 用户不用刷新页面就能扫码。
       */
      function pollConnect() {
        if (document.hidden) return;
        if (connInFlight.v) return;
        connInFlight.v = true;
        api("/dsh-remote/bridge-status").then(function (b) {
          if (!b || !b.ok || !b.connect) return;
          connFailRef.v = 0; // 成功即清零：一次抖动不该把面板染红
          var prev = connPhaseRef.v;
          connPhaseRef.v = b.connect.phase || "";
          setConn(b.connect);
          if (b.connect.phase === "online") {
            // 已连接：立刻补一次二维码/设备列表（首次连上时 prev 不是 online → 无条件重取）
            if (prev !== "online") {
              akeyRetry.attempt = 0; devRetry.attempt = 0;
              loadAccessKey();
              loadDevices();
            } else if (devSessions !== null) {
              refreshDeviceList(); // 手机扫码后设备列表自动出现，无需刷新页面
            }
          } else if (prev === "online") {
            // 【0.7.10】从「已连接」掉下来（bridge 退出 / 被限流 / 设备被锁）：二维码与链接此刻
            // 一定不可用 —— 立刻撤掉，别让用户对着一个扫了也进不去的码反复重试。
            // 重新连上时上面的 online 分支会自动补回，全程不需要刷新页面。
            setAkey(null);
            setAkeyMsg(null);
          }
        }).catch(function (e) {
          // 【0.6.7】原来这里是空 catch（"轮询失败静默：下一轮自动重试"）。在 Windows 上
          // node 半因 process.getuid 崩溃返回 500 时，这段静默让面板**永久**停在
          // 「查询中…」，用户完全无从判断（正是收到的那份诊断报告里的现象）。
          // 现在：连续失败到阈值就把原因摆到连接卡上，并提示可以直接重试。
          connFailRef.v += 1;
          if (connFailRef.v >= CONN_FAIL_VISIBLE) {
            setConn({
              phase: "error",
              online: false,
              text: "状态读取失败",
              detail: "本机状态接口连续 " + connFailRef.v + " 次请求失败："
                + ((e && e.message) ? e.message : String(e))
                + "（面板读不到后台服务状态，扫码/远程访问都不会推进）。可点「重试」，或刷新页面；若持续失败请把诊断信息发给客服。",
              error: { code: "status_unreachable", message: "无法读取本机后台服务状态（/dsh-remote/bridge-status 请求失败）" },
              retryable: true,
              attempts: connFailRef.v,
            });
          }
        })
          .finally(function () { connInFlight.v = false; });
      }

      /** 「重试」按钮：POST /dsh-remote/connect/retry（清退避 + 立刻再走一遍闭环），随后刷新阶段。 */
      var retryConnect = function () {
        setBusy("connect-retry");
        post("/dsh-remote/connect/retry").then(function (b) {
          if (b && b.connect) { connPhaseRef.v = b.connect.phase || ""; setConn(b.connect); }
          setMsg("ok", "已重新开始连接，正在自动重试…");
        }).catch(function (e) {
          setMsg("err", "重试失败：" + e.message);
        }).finally(function () { setBusy(""); });
      };

      /**
       * 【0.7.10】「一键修复 / 重装运行环境」—— 与「🔄 版本与更新」卡里的同一个动作
       * （POST /dsh-remote/self/update，node 半重跑安装脚本并拉起 bridge）。
       * 为什么在连接失败块里也放一个：用户看到错误时最该点的就是它，让他往下翻另一张卡
       * 找同名按钮是纯粹的摩擦（生产诊断里"点了没反应/不知道点哪"正是主要抱怨）。
       * 旧 node 半没有该路由 → 404 → 退回一句人话（绝不静默失败）。
       */
      var repairConnect = function () {
        setBusy("connect-repair");
        setAkeyMsg(null);
        post("/dsh-remote/self/update").then(function (b) {
          if (!b || !b.ok) {
            var why = (b && (b.error || b.detail || b.message)) || "服务端没有接受修复请求";
            throw new Error(why);
          }
          setAkeyMsg({ kind: "ok", text: "已开始重装运行环境（首次约 1~2 分钟，装完会自动启动）。进度会显示在「🖥 后台服务」卡。" });
        }).catch(function (e) {
          setAkeyMsg({ kind: "err", text: "没能启动一键修复：" + e.message + "（可点「复制诊断信息」把详情发给我们）" });
        }).finally(function () { setBusy(""); });
      };

      /** 「复制诊断信息」：版本 / 配置目录 / 阶段 / 最近错误 / 进程状态 / 日志路径（node 半已拼好）。
       *  ★ 2026-09-25：再追加运行环境 `dsh-remote doctor` 的输出 —— 它把「上游端口是怎么来的 /
       *  身份校验过没过 / 守护与 bridge 进程 / 事件订阅与待补发通知 / 带时间戳的日志尾部」一次讲清。
       *  为什么不塞进 bridge-status 的负载：那是 2~3 秒一次的长轮询，而 doctor 要起一次子进程。
       *  取不到就退回原有文本（按钮永不因此失败）。 */
      var copyDiagnostics = function () {
        var base = (connInfo && connInfo.diagnostics) || "";
        if (!base) return;
        var copyNow = function (text) {
          copyText(text).then(function (done) {
            if (!done) {
              // 剪贴板不可用：文案里已给出日志路径，用户可自行查看
              setMsg("warn", "复制失败：浏览器可能限制了剪贴板权限；可展开下方日志路径自行查看。");
              return;
            }
            setCopiedDiag(true);
            later(function () { setCopiedDiag(false); }, 2000);
          });
        };
        // doctor 慢/挂住也不能让按钮失灵：12 秒后就用原有文本复制
        var timer = setTimeout(function () { copyNow(base); }, 12000);
        api("/dsh-remote/doctor", {}, 12000).then(function (r) {
          clearTimeout(timer);
          var t = r && r.ok && r.text ? String(r.text) : "";
          copyNow(t ? base + "\n\n" + t + "\n" : base);
        }).catch(function () {
          clearTimeout(timer);
          copyNow(base);
        });
      };

      // ── 🧾 故障上报（用户主动、可预览、可编辑）与「让 DeepSeek 帮我修」（0.6.12） ──
      // 产品原则（2026-09-23 定的）：**绝不**后台自动上传日志。开发者要看得见故障现场，
      // 但必须由用户自己点、并且能看见"将要发出去的每一个字"。于是：
      //   ① 上报道：预览全文（正文+日志分片）→ 用户可写描述、可取消附带日志 → 确认才发；
      //   ② 修复道：给用户一段提示词，让他本机的 DSH 自己修并产出结论报告，再把报告回传。
      // 这两条把"客服来回问"变成"一次到位"，而且不需要我们发版。

      /** 打开「上报故障」：先拉预览（= 确认后真正会发出去的全文）。 */
      var openDiagReport = function () {
        setDiagView("report"); setDiagMsg(null); setDiagBundle(null);
        setDiagBusy("bundle");
        api("/dsh-remote/diag/bundle").then(function (b) {
          if (b && b.ok) setDiagBundle(b);
          else setDiagMsg({ kind: "err", text: "读取诊断信息失败，请稍后重试。" });
        }).catch(function (e) {
          setDiagMsg({ kind: "err", text: "读取诊断信息失败：" + e.message });
        }).finally(function () { setDiagBusy(""); });
      };

      /** 提交上报：正文（含用户描述）+ 日志分片，全部走既有反馈通道。 */
      var submitDiagReport = function (extra) {
        var body = {
          note: extra && extra.note !== undefined ? extra.note : diagNote,
          attachLogs: diagAttachLogs,
          report: (extra && extra.report) || "",
        };
        setDiagBusy("report"); setDiagMsg(null);
        post("/dsh-remote/diag/report", body).then(function (b) {
          if (b && b.ok) {
            var warn = (b.warnings && b.warnings.length) ? "（" + b.warnings.join("；") + "）" : "";
            setDiagMsg({ kind: "ok", text: "✅ 已上报给开发者（编号 " + (b.id || "?") + "）" + warn + "。可在「用户反馈 → 我的反馈」里看到后续回复。" });
            setFixReport(""); setDiagNote("");
          } else {
            setDiagMsg({ kind: "err", text: (b && b.error) || "上报失败，请稍后重试。" });
          }
        }).catch(function (e) {
          setDiagMsg({ kind: "err", text: "上报失败：" + e.message });
        }).finally(function () { setDiagBusy(""); });
      };

      /** 打开「让 DeepSeek 帮我修」：拉提示词（含当前故障上下文）。 */
      var openFixPrompt = function () {
        setDiagView("fix"); setDiagMsg(null); setFixPrompt(null);
        setDiagBusy("prompt");
        api("/dsh-remote/diag/fix-prompt").then(function (b) {
          if (b && b.ok && b.prompt) setFixPrompt(b);
          else setDiagMsg({ kind: "err", text: "读取修复提示词失败，请稍后重试。" });
        }).catch(function (e) {
          setDiagMsg({ kind: "err", text: "读取修复提示词失败：" + e.message });
        }).finally(function () { setDiagBusy(""); });
      };

      var copyFixPrompt = function () {
        var text = (fixPrompt && fixPrompt.prompt) || "";
        if (!text) return;
        copyText(text).then(function (done) {
          if (done) setDiagMsg({ kind: "ok", text: "✅ 提示词已复制。粘到 DeepSeek Harness 里发送，它会自己检查并修复；跑完把它的结论报告贴回下面。" });
          else setDiagMsg({ kind: "warn", text: "复制失败（浏览器可能限制了剪贴板）：可手动选中下面的文本复制。" });
        });
      };

      function setMsg(kind, text) { setMessage({ kind: kind, text: text }); }

      // ---------- 登录(密码/短信) ----------
      var doLogin = function () {
        if (!phone.trim() || !pass) { setMsg("err", "请填写手机号与密码"); return; }
      /**
       * 账号落盘（POST /dsh-remote/config）后的统一提示。
       *
       * 为什么单独抽出来：这次"换账号后设备不出现"的故障就是**静默失败**造成的 ——
       * /config 会顺带重启 bridge（让新账号生效），但其返回的 bridgeRestart 前端从来不看，
       * 于是"服务没重启成功"和"一切正常"在界面上长得一模一样。
       */
      function applyAccountSaved(cfg, okText) {
        var br = cfg && cfg.bridgeRestart;
        // B2/B3：登录响应已改成"立即返回"（statusPending=true，只回最小 config 回显）——
        // 合并进现有 st（不覆盖 service/connect 等已渲染数据），其余信息后台静默补。
        if (cfg && cfg.statusPending) {
          setSt(function (prev) {
            var base = prev && typeof prev === "object" ? prev : {};
            return Object.assign({}, base, { ok: true, config: Object.assign({}, (base && base.config) || {}, cfg.config || {}) });
          });
          if (br && br.ok === false && br.status !== "running" && br.status !== "provisioning" && br.status !== "skipped") {
            setMsg("warn", okText + "；但后台服务未能自动重启："
              + ((br.detail || br.status) || "未知原因")
              + " —— 新账号可能收不到这台设备，请点下方「重启服务」或重启一次 dsh web。");
          } else {
            setMsg("ok", okText + "（正在准备远程服务…）");
          }
          refreshQuiet();
          return;
        }
        setSt(cfg);
        if (br && br.ok === false && br.status !== "running" && br.status !== "provisioning" && br.status !== "skipped") {
          setMsg("warn", okText + "；但后台服务未能自动重启："
            + ((br.detail || br.status) || "未知原因")
            + " —— 新账号可能收不到这台设备，请点下方「重启服务」或重启一次 dsh web。");
          return;
        }
        setMsg("ok", okText);
      }

        if (!lcap || !lcap.id || !lcapTxt.trim()) { setMsg("err", "请输入图中验证码（点击图片可刷新）"); if (!lcap) loadCaptcha("login"); return; }
        var prevPhone = (st && st.config && st.config.phone) || "";
        setBusy("login");
        post("/dsh-remote/login", { phone: phone.trim(), password: pass, captcha_id: lcap.id, captcha_answer: lcapTxt.trim() })
          .then(function (body) {
            if (body.ok || body.status === 200) {
              // B3（2026-11-07）：**登录请求成功即切已登录 UI**，不再等 /config（它要保存配对、
              // 重启 bridge、拉衍生信息）。按钮忙碌态只覆盖真正的登录请求。
              setBusy("");
              setSt(function (prev) {
                var base = prev && typeof prev === "object" ? prev : {};
                return Object.assign({}, base, {
                  ok: true,
                  config: Object.assign({}, (base && base.config) || {}, {
                    phone: phone.trim(), hasPhone: true, hasPassword: true
                  })
                });
              });
              setMsg("ok", "登录成功，正在准备远程服务…");
              return post("/dsh-remote/config", { phone: phone.trim(), password: pass }).then(function (cfg) {
                // 切换连接账号（手机号与之前不同）：清除旧账号留下的反馈线程凭据
                if (prevPhone !== phone.trim()) fbClearThreads();
                setPwdOpen(false); // 登录成功（可能从「忘记密码」返回）→ 收起重置表单
                setPass(""); setLcapTxt(""); setLcap(null);
                applyAccountSaved(cfg, "✅ 登录成功，账号已保存");
              }).catch(function (e) {
                // 账号已登录成功，只是本机配对保存失败：如实提示，不影响已登录 UI
                setMsg("warn", "登录成功，但本机配对信息保存失败：" + (e && e.message ? e.message : e) + "（可重试或重启面板）");
              });
            }
            var relayBody = body.body || {};
            var errText = (relayBody.error && relayBody.error.message) || body.error || ("登录失败(" + (body.status || "?") + ")");
            setMsg("err", String(errText));
            setLcapTxt(""); setLcap(null); loadCaptcha("login");
          })
          .catch(function (e) { setMsg("err", "登录失败: " + e.message); })
          .finally(function () { setBusy(""); });
      };

      var sendRegSms = function () {
        if (!/^1\d{10}$/.test(rphone.trim())) { setMsg("err", "请输入正确的手机号"); return; }
        if (rcap && (!rcap.id || !rcapTxt.trim())) { setMsg("err", "请输入图中验证码（点击图片可刷新）"); return; }
        setBusy("sms");
        post("/dsh-remote/sms-code", { phone: rphone.trim(), ...(rcap ? { captcha_id: rcap.id, captcha_answer: rcapTxt.trim() } : {}) })
          .then(function (body) {
            var testCode = body && (body.test_code || (body.body && body.body.test_code));
            setRcap(null); setRcapTxt("");
            if (testCode) setMsg("ok", "验证码已发送(测试码: " + testCode + ")");
            else setMsg("ok", "验证码已发送");
            var s = 60; setRsmsBtn(s + "s");
            var t = setInterval(function () { s--; if (s <= 0) { clearInterval(t); setRsmsBtn("获取验证码"); } else setRsmsBtn(s + "s"); }, 1000);
          })
          .catch(function (e) {
            var relayError = e.body && e.body.body && e.body.body.error;
            if (relayError && relayError.code === "captcha_invalid") {
              setRcapTxt(""); loadCaptcha("register");
              setMsg("err", "发送次数较多，请输入图中验证码后重试");
            } else setMsg("err", "发送失败: " + e.message);
          })
          .finally(function () { setBusy(""); });
      };

      var doRegister = function () {
        if (!/^1\d{10}$/.test(rphone.trim())) { setMsg("err", "请输入正确的手机号"); return; }
        if (!rsms.trim()) { setMsg("err", "请填写短信验证码"); return; }
        if (rpass.length < 8) { setMsg("err", "密码至少 8 位"); return; }
        if (rpass !== rpass2) { setMsg("err", "两次输入的密码不一致"); return; }
        setBusy("register");
        // reg_source：注册来源（增长约定）——面板内注册 = panel_register；
        // 手机端网页注册走 clients/dsh-web/native.html（= remoteweb_register）。
        // 节点半 /dsh-remote/register 全量透传 body，企业端白名单外的值会归一成 api_unknown。
        var regPayload = { phone: rphone.trim(), sms_code: rsms.trim(), password: rpass, reg_source: "panel_register" };
        var invite = rInvite.trim().toUpperCase();
        if (invite) regPayload.invite_code = invite;
        if (rcap) { regPayload.captcha_id = rcap.id; regPayload.captcha_answer = rcapTxt.trim(); }
        post("/dsh-remote/register", regPayload)
          .then(function (body) {
            if (body.ok || body.status === 201 || (body.body && body.body.token)) {
              // B3：注册成功即切已登录 UI（与登录同一策略），/config 异步完成配对保存。
              setBusy("");
              setSt(function (prev) {
                var base = prev && typeof prev === "object" ? prev : {};
                return Object.assign({}, base, {
                  ok: true,
                  config: Object.assign({}, (base && base.config) || {}, {
                    phone: rphone.trim(), hasPhone: true, hasPassword: true
                  })
                });
              });
              setMsg("ok", "注册成功，正在准备远程服务…");
              return post("/dsh-remote/config", { phone: rphone.trim(), password: rpass }).then(function (cfg) {
                setPwdOpen(false);
                setRphone(""); setRpass(""); setRpass2(""); setRsms(""); setRcap(null); setRcapTxt(""); setRInvite("");
                applyAccountSaved(cfg, "✅ 注册成功，已自动登录");
              }).catch(function (e) {
                setMsg("warn", "注册成功，但本机配对信息保存失败：" + (e && e.message ? e.message : e));
              });
            }
            var b = body.body || {};
            setMsg("err", (b.error && b.error.message) || "注册失败(" + (body.status || "?") + ")");
          })
          .catch(function (e) { setMsg("err", "注册失败: " + e.message); })
          .finally(function () { setBusy(""); });
      };

      var doLogout = function (clearForm) {
        setBusy("logout");
        post("/dsh-remote/logout").then(function (body) {
          setSt(body); setAccount(null); setQuota(null);
          // 清空一次性访问密钥/二维码/授权设备等本地状态（退出后不得残留可见）
          setAkey(null); setAkeyMsg(null);
          // 退出登录：清除本机保存的用户反馈线程凭据（thread_token 见 FB_THREADS_KEY），
          // 反馈历史保留在服务端（按账号校验），账号身份变化后本机不再可见旧线程。
          fbClearThreads();
          setPwdOpen(false); // 退出登录后回到登录卡，收起重置/修改密码表单
          if (clearForm) { setPhone(""); setPass(""); setLcapTxt(""); setLcap(null); setRphone(""); setRpass(""); setRpass2(""); setRsms(""); setRsmsBtn("获取验证码"); setRcapTxt(""); setRcap(null); }
          setMessage(null);
        }).catch(function (e) { setMsg("err", "退出失败: " + e.message); })
          .finally(function () { setBusy(""); });
      };

      // ---------- 🔒 修改密码 / 忘记密码（共用：短信验证码重置；企业端公开 POST /api/password/reset） ----------
      // 图形验证码 + 短信验证码复用既有 /dsh-remote/captcha、/dsh-remote/sms-code 防刷路径；
      // 新密码 ≥8 位。成功后企业端使全部授权设备/会话失效（含 E2EE 派生口令）→ 本地登出，
      // 提示用新密码重新登录（登录成功会把新密码写回本地 config，覆盖旧口令并重建 E2EE 派生）。
      // 两处入口共用同一组字段/函数（pwdOpen/pwdCap/pwdCapTxt/pwdSms/pwdSmsBtn/pwdNew 与
      // togglePwdForm/sendPwdSms/doResetPwd/renderResetPwdForm，避免重复实现）：
      //   - 账号卡「🔒 修改密码」：fromLogin=false，手机号以当前登录账号为准（只读）；
      //   - 登录卡「忘记密码？」：fromLogin=true，手机号预填登录输入、可改；成功后请用新密码登录。
      var PWD_RESET_WARN = "修改后所有已授权设备/会话将失效，需重新登录与解锁";

      function pwdLoadCaptcha() {
        setPwdCap({ id: null, svg: '<span class="dru-hint">加载中</span>' });
        fetch("/dsh-remote/captcha").then(function (r) {
          return r.text().then(function (text) {
            if (!r.ok) throw new Error("http " + r.status);
            var body = null; try { body = JSON.parse(text); } catch (e) { body = null; }
            if (body && body.captcha_id) setPwdCap({ id: body.captcha_id, svg: body.svg || "" });
            else if (body && body.svg) setPwdCap({ id: null, svg: body.svg });
            else setPwdCap({ id: null, svg: null });
          });
        }).catch(function () { setPwdCap({ id: null, svg: null }); });
      }
      /** 展开/收起重置密码表单（账号卡「修改密码」与登录卡「忘记密码」共用开关）。 */
      var togglePwdForm = function () {
        var next = !pwdOpen;
        setPwdOpen(next);
        setMessage(null);
        if (next && !pwdCap) pwdLoadCaptcha();
      };
      /** 发送短信验证码（图形验证码防刷；captcha_invalid → 重载验证码提示重试）。ph 由调用方给出：
       * 账号卡=当前登录手机号；登录卡「忘记密码」=表单输入手机号。 */
      var sendPwdSms = function (ph) {
        ph = String(ph || "").trim();
        // 账号卡改密(隐私契约):phone 为空 = 由服务端取本机账号真号发码;仅当显式填了非法号才报错
        if (ph && !/^1\d{10}$/.test(ph)) { setMsg("err", "请输入正确的手机号"); return; }
        if (!pwdCap || !pwdCap.id || !pwdCapTxt.trim()) { setMsg("err", "请输入图中验证码（点击图片可刷新）"); return; }
        setBusy("pwd-sms");
        post("/dsh-remote/sms-code", { phone: ph, captcha_id: pwdCap.id, captcha_answer: pwdCapTxt.trim() })
          .then(function (body) {
            var testCode = body && (body.test_code || (body.body && body.body.test_code));
            setPwdCap(null); setPwdCapTxt(""); // 验证码一次性：发送后失效
            if (testCode) setMsg("ok", "验证码已发送(测试码: " + testCode + ")");
            else setMsg("ok", "验证码已发送");
            var s = 60; setPwdSmsBtn(s + "s");
            var t = setInterval(function () { s--; if (s <= 0) { clearInterval(t); setPwdSmsBtn("获取验证码"); } else setPwdSmsBtn(s + "s"); }, 1000);
          })
          .catch(function (e) {
            var relayError = e.body && e.body.body && e.body.body.error;
            if (relayError && relayError.code === "captcha_invalid") {
              setPwdCapTxt(""); pwdLoadCaptcha();
              setMsg("err", "发送次数较多，请输入图中验证码后重试");
            } else setMsg("err", "发送失败: " + e.message);
          })
          .finally(function () { setBusy(""); });
      };
      /**
       * 确认重置密码：POST /dsh-remote/password/reset → 成功后本地登出，提示用新密码登录。
       * @param {string} ph - 手机号（账号卡=当前登录账号；登录卡「忘记密码」=表单输入）。
       * @param {boolean} fromLogin - true=登录卡「忘记密码」；false=账号卡「修改密码」。
       */
      var doResetPwd = function (ph, fromLogin) {
        ph = String(ph || "").trim();
        if (ph && !/^1\d{10}$/.test(ph)) { setMsg("err", "请输入正确的手机号"); return; }
        if (!ph && fromLogin) { setMsg("err", "请输入正确的手机号"); return; } // 登录卡忘记密码必须显式填号
        if (!pwdSms.trim()) { setMsg("err", "请填写短信验证码"); return; }
        if (pwdNew.length < 8) { setMsg("err", "新密码至少 8 位"); return; }
        setBusy("pwd-reset");
        post("/dsh-remote/password/reset", { phone: ph, sms_code: pwdSms.trim(), new_password: pwdNew })
          .then(function (body) {
            var ok = !!(body && (body.ok === true || (body.body && body.body.ok === true)));
            if (!ok) {
              var relayBody = (body && body.body) || body || {};
              var errText = (relayBody.error && (relayBody.error.message || relayBody.error))
                || relayBody.detail || ("修改失败(" + ((body && body.status) || "?") + ")");
              setMsg("err", (fromLogin ? "重置失败：" : "修改失败：") + String(errText));
              setPwdSms(""); // 短信验证码一次性：失败后需重新获取
              return undefined;
            }
            // 成功：全部授权设备/会话已失效（含 E2EE）→ 本地登出清掉 config 旧口令与本地凭据，
            // 提示用新密码重新登录（登录会把新口令写入 config 并重启 bridge / 重建 E2EE）。
            setBusy("pwd-logout");
            return post("/dsh-remote/logout").then(function (lb) {
              setSt(lb); setAccount(null); setQuota(null);
              setAkey(null); setAkeyMsg(null);
              fbClearThreads();
              setPwdOpen(false); setPwdSms(""); setPwdNew(""); setPwdCap(null); setPwdCapTxt(""); setPwdSmsBtn("获取验证码");
              if (fromLogin) {
                // 「忘记密码」成功：本机登出完成 → 回到登录表单提示用新密码登录（手机号保留，便于直接重登）
                setPass(""); setLcapTxt(""); setLcap(null); loadCaptcha("login");
                setMsg("ok", "✅ 密码已重置成功：" + PWD_RESET_WARN + "，本机已退出登录。请用新密码登录。");
              } else {
                setMsg("ok", "✅ 密码已修改成功：所有已授权设备与会话已失效，本机已退出登录。" +
                  "请在下方账号卡用「新密码」重新登录——登录会更新本机保存的密码并重新启用端到端加密（E2EE）。");
              }
            }).catch(function (e) {
              setMsg("err", "密码已" + (fromLogin ? "重置" : "修改") + "成功，但本机退出登录失败：" + e.message + "（建议手动「退出登录」后用新密码重新登录，以更新本机配置密码）");
            });
          })
          .catch(function (e) { setMsg("err", (fromLogin ? "重置失败: " : "修改失败: ") + e.message); })
          .finally(function () { setBusy(""); });
      };

      var toggleBridge = function (start) {
        setBusy(start ? "start" : "stop");
        post(start ? "/dsh-remote/start" : "/dsh-remote/stop")
          .then(function (body) {
            setSt(body);
            setMsg(body.ok ? "ok" : "err", body.ok ? (start ? "✅ 后台服务已启动" + (body.pid ? " (pid=" + body.pid + ")" : "") : "后台服务已停止") : (body.detail || body.status || "操作失败"));
          })
          .catch(function (e) { setMsg("err", (start ? "启动" : "停止") + "失败: " + e.message); })
          .finally(function () { setBusy(""); });
      };

      /**
       * 重启 DeepSeek harness：插件本体与浏览器半在进程启动时装载，首次安装/在线更新后
       * 必须重启才生效。重启会短暂断开本页面 —— 这里轮询等它回来，然后自动刷新。
       */
      var restartHarness = function () {
        setBusy("restart");
        post("/dsh-remote/harness/restart")
          .then(function (body) {
            setSt(body);
            setMsg("ok", "🔄 正在重启 DeepSeek harness" + (body && body.mode ? "（" + body.mode + "）" : "") +
              "…约 2~10 秒，页面会自动刷新，无需手动操作。");
            waitHarnessBack(0, false);
          })
          .catch(function (e) {
            setBusy("");
            // 桌面端（Electron 宿主）：Host 由桌面应用托管，重启被**有意拒绝** —— 这不是故障，
            // 是"这个动作在这里不该做"。用中性提示告知正确做法，不要写成"重启失败"吓用户。
            var b = e && e.body;
            if (b && b.status === "desktop-managed") {
              setSt(b);
              setMsg("warn", "ℹ️ " + (b.error || "桌面端不能单独重启 Host") );
              return;
            }
            setMsg("err", "重启失败: " + e.message + " —— 请手动重启 DeepSeek harness（退出后重新启动）。");
          });
      };

      /**
       * 【自动化】首次安装/在线更新后自动重启 DeepSeek harness —— 用户不需要点任何按钮。
       *
       * 为什么能自动:① 重启只是重启 dsh web(bridge 与手机端连接不受影响);② 重启后
       * waitHarnessBack 会轮询到它回来并**自动刷新页面**,面板与「连接中→已连接」流程继续跑完。
       * 安全阀:① 面板不可见(用户没在看)→ 不计时,回来再继续;② 15 秒倒计时内可一键取消,
       * 取消标记按本次 pending 事件(at 时间戳)持久化,同一事件不再自动重启(下次安装/更新会重新触发);
       * ③ 面板上有其他操作在跑(busy≠"")→ 暂停计时,避免打断用户正在做的事。
       */
      var AUTO_RESTART_DELAY_MS = 15000;
      var RESTART_CANCEL_KEY = "dsh-remote-auto-restart-cancelled";

      function autoRestartCancelled(at) {
        try { return localStorage.getItem(RESTART_CANCEL_KEY) === String(at || ""); } catch (e) { return false; }
      }
      function markAutoRestartCancelled(at) {
        try { localStorage.setItem(RESTART_CANCEL_KEY, String(at || "")); } catch (e) { /* 忽略 */ }
      }

      /** 轮询等待 harness 回来；观察到「断过又恢复」或等待足够久后自动刷新页面。 */
      var waitHarnessBack = function (tries, sawDown) {
        if (tries > 40) { setMsg("err", "重启后仍未就绪，请手动刷新页面或重启 DeepSeek harness。"); setBusy(""); return; }
        setTimeout(function () {
          fetch("/dsh-remote/status", { cache: "no-store" })
            .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
            .then(function () {
              if (sawDown || tries >= 8) { location.reload(); return; }
              waitHarnessBack(tries + 1, sawDown);
            })
            .catch(function () { waitHarnessBack(tries + 1, true); });
        }, 1500);
      };

      var saveLocal = function () {
        if (!selfHost.trim() || !localKey.trim()) { setMsg("err", "请填写服务器地址与访问密钥"); return; }
        setBusy("local");
        post("/dsh-remote/config", { mode: "local", selfHostUrl: selfHost.trim(), localKey: localKey.trim() })
          .then(function (body) {
            // 切换到自建服务（连接账号上下文变为本地无账号）：清除 SaaS 账号的反馈线程凭据
            fbClearThreads();
            setPwdOpen(false);
            // B2：登录/配对响应现在是精简的（statusPending）→ 合并最小 config 回显，其余静默补
            if (body && body.ok && body.statusPending) {
              setSt(function (prev) {
                var base = prev && typeof prev === "object" ? prev : {};
                return Object.assign({}, base, { ok: true, config: Object.assign({}, (base && base.config) || {}, body.config || {}) });
              });
              refreshQuiet();
            } else {
              setSt(body);
            }
            setSelfHost(""); setLocalKey("");
            setMsg(body && body.ok ? "ok" : "err", body && body.ok ? "✅ 已切换到自建服务，后台服务已重启" : ((body && (body.error || (body.body && body.body.error))) || "保存失败"));
          })
          .catch(function (e) { setMsg("err", "保存失败: " + e.message); })
          .finally(function () { setBusy(""); });
      };

      /**
       * 拉取邀请视图数据：公共配置（邀请规则/试用天数）+ 我的邀请记录。
       * 【0.6.9 修正】记录拉取失败**不再静默当成"没有记录"**：否则用户会以为
       * "新用户明明装好了却没记上"。失败时记下原因，由列表位置给出「重试」。
       */
      var loadInvite = function () {
        setInviteLoading(true);
        setInviteErr(null);
        setInviteCopyErr(null);
        api("/dsh-remote/remote-url").then(function (b) {
          var pubBody = (b && b.publicConfig) || {};
          setPub(pubBody);
        }).catch(function () { /* 规则取不到 → 用默认 n=3/days=15 兜底，不打扰 */ });
        api("/dsh-remote/invite-records").then(function (b) {
          if (b && b.ok) {
            setInviteData({ records: Array.isArray(b.records) ? b.records : [], rewards: Array.isArray(b.rewards) ? b.rewards : [] });
          } else {
            setInviteData({ records: [], rewards: [] });
            setInviteErr(String((b && (b.error || b.detail)) || "服务端未返回邀请记录"));
          }
        }).catch(function (e) {
          setInviteData({ records: [], rewards: [] });
          setInviteErr((e && e.message) ? String(e.message) : "网络错误");
        }).finally(function () { setInviteLoading(false); });
      };

      var field = function (label, inputEl) {
        return h("div", { className: "dru-field" }, h("label", null, label), inputEl);
      };
      var input = function (attrs) { return h("input", Object.assign({ className: "dru-input", type: "text" }, attrs)); };
      var card = function (title, children) { return h("div", { className: "dru-card" }, title ? h("h3", null, title) : null, children); };
      /**
       * 邀请奖励约定：优先 public-config 下发的 invite_rule，取不到才用与线上一致的兜底常量。
       * off=true（n / days 被显式配成 0）表示拉新已关闭 → 所有拉新入口/卡片整体隐藏。
       */
      function inviteRuleOf() {
        var raw = (pub && pub.invite_rule) || null;
        var r = raw || {};
        // 与 planFactsOf 同一套取值规则：**只判「缺没缺」，不判「大不大」**。
        // n / days 配成 0 是「关闭」这一合法状态（下面 off 会置 true 并隐藏所有拉新入口），
        // 绝不能用 `> 0` 把 0 吃掉再回落成 1/3 —— 那正是后端 `|| 3 / || 15` 的同款 bug。
        var n = firstNum([r.n]);
        var days = firstNum([r.days]);
        return {
          n: n === null ? INVITE_RULE_FALLBACK.n : n,
          days: days === null ? INVITE_RULE_FALLBACK.days : days,
          off: inviteOffFrom(raw)
        };
      }
      /**
       * 🎁 邀请收益引导气泡（0.6.9）。
       *
       * 要解决的问题（用户原话）：按钮只写了「带新用户换会员」四个字，**没有说清能拿到什么**
       * —— 用户看不出点进去是「带 1 位新用户 → 得 3 天 PRO」。所以把收益摆到按钮旁边。
       *
       * 数字**全部来自后台** public-config 的 invite_rule（走 inviteRuleOf）：
       *   · 关闭态（n / days 被配成 0）→ **不渲染**（活动都关了，再引导就是骗点击）；
       *   · 取不到配置 → inviteRuleOf 已回落成与线上一致的 {n:1, days:3}；
       *   · `0` 是合法值，绝不会被当成「取不到」再回落（见 inviteOffFrom 的注释）。
       * 同一屏只在这里出现一次 —— 账号卡是邀请的唯一入口，别处不再重复放。
       *
       * 交互克制：进入时一次 320ms 弹入，之后每 4.5s 一次轻微呼吸（占空比 ~28%，不是持续闪烁）；
       * 可关闭且关闭后永久记住（localStorage）；`prefers-reduced-motion: reduce` 下完全不动。
       * 无障碍：整条是 role=status + aria-live=polite + aria-atomic 的**完整句子**
       * （不播报裸数字）；触发按钮用 aria-describedby 指过来，聚焦即能听到收益。
       */
      function renderInviteTip() {
        if (inviteTipDismissed) return null;
        var r = inviteRuleOf();
        if (r.off) return null; // 活动关闭 → 不引导
        return h("div", { className: "dru-tip-wrap" },
          h("div", {
            className: "dru-tip",
            id: INVITE_TIP_ID,
            role: "status",
            "aria-live": "polite",
            "aria-atomic": "true"
          },
            h("span", { className: "dru-tip-ic", "aria-hidden": "true" }, "🎁"),
            h("span", null,
              "带 ", h("b", null, r.n + " 位新用户"), " → 你得 ", h("b", null, r.days + " 天 PRO")),
            h("button", {
              type: "button",
              className: "dru-tip-close",
              // 这一次点击现在有两层效果（0.6.10）：不再提示 + 把两个营销入口收进账号卡「更多」。
              // 名称/提示里把后果说清楚 —— 用户按下去的是一件事，界面变的是两处，别让他莫名其妙。
              "aria-label": "关闭邀请奖励提示（「升级」与「带新用户」入口将收进「更多」）",
              title: "不再提示：「升级」与「带新用户」入口收进「更多」",
              onClick: function () {
                inviteTipDismiss();          // 老键：气泡已关（含义不变）
                setInviteTipDismissed(true);
                mktMoreFold();               // 新键：营销入口已收纳
                setMktFolded(true);
              }
            }, "✕")
          )
        );
      }
      /**
       * 把 public-config 的套餐配置收敛成一份事实对象（**线上真形状优先**）。
       *
       * 取值顺序（每个字段各自独立回落，绝不因为一个字段缺失就把整份配置丢掉）：
       *   mbps  ← plans[key].max_mbps → plans[key].mbps(旧形状) → PLAN_FACTS[key].mbps
       *   gb    ← plans[key].monthly_gb → plans[key].gb(旧形状) → PLAN_FACTS[key].gb
       *   price ← prices[key] → plans[key].price(旧形状) → PLAN_FACTS[key].price
       * `fromServer` = 服务端确实下发了本档的套餐对象（→ 数字已权威，不再写相对说法）。
       * name 只取本地常量：服务端不下发展示名，且它是 UI 文案不是配置。
       */
      function planFactsOf(key) {
        var base = PLAN_FACTS[key] || PLAN_FACTS.pro;
        var srvPlan = pub && pub.plans ? pub.plans[key] : null;
        var srvPrices = pub && pub.prices ? pub.prices[key] : null;
        var obj = srvPlan && typeof srvPlan === "object" ? srvPlan : null;
        return {
          name: base.name,
          mbps: firstNum([obj && obj.max_mbps, obj && obj.mbps, base.mbps]),
          gb: firstNum([obj && obj.monthly_gb, obj && obj.gb, base.gb]),
          price: firstNum([srvPrices, obj && obj.price, base.price]),
          fromServer: !!obj
        };
      }
      // 【0.6.11 删除】`planSpecText()` / `freeMbpsOf()` 已随「更多」里的档位明细（renderPlanDetail）
      // 一起删掉：面板从此**不再渲染任何 Mbps / GB / 价格数字**（用户约定：「插件面板里面不要展示
      // 『更多』里的 PRO 版本流量带宽，我看你把数字都展示出来了」）。
      // 特意**保留** planFactsOf() / PLAN_FACTS / firstNum()：planFactsOf 仍被 upgradePath() 用来取
      // 档位**展示名**（PRO / Pro Max，服务端不下发名字），它们仍然可达，不是死代码。
      /**
       * 转化那条路的套餐键与文案（dimension = "size" 额度维度 | "bandwidth" 带宽维度，
       * 后者用于「连接偏慢」场景）。免费 → 升 PRO；PRO → 升 Pro Max；Pro Max 无更高档 → null（只剩拉新路）。
       *
       * 【0.6.10】这里只给**定性**措辞（更快 / 额度更多），不再把「5 Mbps · 20 GB/月，¥20/月」写在
       * 按钮和 title 上 —— 主界面不摆具体数值（用户约定：外面写死带宽数字与设计语言冲突）。
       * 【0.6.11】面板里已经**没有**任何地方摆精确规格了（renderPlanDetail 按用户约定删除，
       * 见下）；所以 title 里也不再指路「档位规格见账号卡『更多』」——那块已经不存在。
       * label / title 仍然同源（同一句 gain），服务端下发了 pub.plans 也不会自相矛盾。
       */
      function upgradePath(dimension) {
        var plan = account ? account.plan : "free";
        var isMemberNow = plan === "pro" || plan === "pro_max";
        var key = !isMemberNow ? "pro" : plan === "pro" ? "pro_max" : "";
        if (!key) return null; // 已是 Pro Max：没有更高档，不显示「升级」这条
        var name = planFactsOf(key).name; // 展示名只来自本地常量（服务端不下发）
        // 定性收益按维度分：慢 → 讲带宽更高、连接更快；额度将尽 → 讲额度更多、不再被限速。
        var gain = dimension === "bandwidth" ? "带宽更高、连接更快" : "额度更多、不再被限速";
        return {
          key: key,
          gain: gain,
          label: "🚀 升级 " + name + "：" + gain,
          title: "升级到 " + name + "：" + gain + "（带登录态打开套餐页，会员额度按自然月计量，档位规格与价格以套餐页为准）"
        };
      }
      /**
       * 🔀 转化 or 拉新（0.6.9）：在用户**正在疼**的时刻（免费额度将尽 / 已被限速 / 连接偏慢）
       * 给一个明确二选一 —— 要么升级套餐（转化），要么带新用户换会员时长（拉新）。
       *
       * 与上一版的区别：两条路都是**真按钮**（.dru-btn，命中区 ≥44px、有 :focus-visible 焦点环），
       * 不再是一行 12px 灰字文字链；拉新那条必须说清是**交换**（带 N 位新用户 → 得 M 天 PRO），
       * 不能只说「邀请好友」。
       *
       * 事实约定（线上 public-config / 运营公布值，见文件顶部 PLAN_FACTS 注释）：
       *   · 邀请：每 n 位**新用户** → 邀请人得 days 天 PRO（invite_rule {n:1, days:3}）
       *   · 被邀请人**没有任何额外奖励**（trial_days = 0）→ 绝不写「双方都得」
       *   · 计入条件：对方用你的链接**注册新账号** + 在电脑上**装好 dsh-remote-web 并上线**
       *   · 会员按自然月计量：3 天是**会员时长**、不是额度（不写「3 天能拿 20GB」）
       *   · 【0.6.10】这块只给**定性**措辞（更快 / 额度更多）
       *   · 【0.6.11】具体 Mbps / GB / 价格**全面板都不再出现**（原「更多」里的档位明细已按用户约定删除）
       * kind = "quota"（额度将尽/已限速）| "slow"（连接偏慢，带宽维度措辞）
       *
       * 关闭态（invite_rule.n / days 配成 0）与单路收敛：
       *   · 拉新关闭 → 不渲染拉新按钮，也不留空位；文案改成单路（标题/副句/说明同步收口）。
       *   · 已是 Pro Max（没有更高档）→ 只剩拉新那一路，此时它接主 CTA 样式。
       *   · 两路都没了（Pro Max + 拉新关闭）→ **整块返回 null**，不留一个空壳块。
       */
      function renderDualPath(kind) {
        var r = inviteRuleOf();
        var isSlow = kind === "slow";
        // 慢 → 带宽维度措辞（带宽更高、连接更快）；额度将尽 → 额度维度措辞（额度更多）。
        // 【0.6.10】两路都只给**定性**说法，具体数值（5 Mbps / 20 GB/月 / ¥20）不出现。
        // 【0.6.11】这些数字现在**面板里哪儿都没有**了（原「更多」里的档位明细已删，见 renderAccount 上方注释）。
        var up = upgradePath(isSlow ? "bandwidth" : "size");
        var inviteOk = !r.off;
        if (!up && !inviteOk) return null; // 两路都没有 → 整块不显示（会员 + 拉新关闭）
        // 【0.6.10】用户已经关掉过引导（＝营销入口已收纳进账号卡「更多」）→ 这块整体不渲染。
        // 它存在的唯一目的就是「在用户正在疼的时刻当场给出这两条营销路」；既然用户已经明确
        // 关掉过营销提示，就不该在这里再摆一遍（否则「收纳」名不副实）。留一个没有按钮的空壳
        // 更不行 —— 与上面「两路都没有」同款处理：要么给得出路，要么整块不出现。
        // 出路没有断：账号卡「更多」入口始终在，里面的两条入口原样可用。
        if (mktFolded) return null;
        var twoWay = !!up && inviteOk;
        var inviteLabel = "🎁 带 " + r.n + " 位新用户：换 " + r.days + " 天 PRO";
        var inviteTitle = "带 " + r.n + " 位还没注册过的新用户（用你的链接注册 + 装好电脑端并上线）→ 你得 " + r.days + " 天 PRO";
        var title = twoWay
          ? (isSlow ? "⚡ 连接偏慢，两条路提升带宽" : "⚡ 免费额度将尽 / 已被限速，两条路接着用")
          : up
            ? (isSlow ? "⚡ 连接偏慢：升级带宽可以更快" : "⚡ 免费额度将尽 / 已被限速：升级套餐继续用")
            : (isSlow ? "⚡ 连接偏慢：带新用户可换会员时长" : "⚡ 免费额度将尽 / 已被限速：带新用户可换会员时长");
        var sub = twoWay
          ? (isSlow
              ? "免费档带宽有限：排队、跨网、高峰期会被限速，这是慢的主因。要么升级带宽，要么带新用户换会员时长。"
              : "免费额度用完会被限速，继续用只有两条路：要么升级套餐，要么带一位新用户换会员时长。")
          : up
            ? (isSlow
                ? "免费档带宽有限：排队、跨网、高峰期会被限速，这是慢的主因；升级带宽可直接改善。"
                : "免费额度用完会被限速；升级套餐即可继续用（会员额度按自然月计量）。")
            : "带一位还没注册过的新用户，换 " + r.days + " 天 PRO：对方用你的邀请链接注册新账号 + 在电脑上装好 dsh-remote-web 并上线后自动到账。";
        return h("div", { className: "dru-dual" },
          h("div", { className: "dru-dual-title" }, title),
          h("div", { className: "dru-dual-sub" }, sub),
          h("div", { className: "dru-dual-actions" },
            // 转化路：带登录态打开套餐页，复用既有 openUpgradeAuth，不凭空造 URL
            up
              ? h("button", {
                  type: "button",
                  className: "dru-btn dru-btn-primary",
                  disabled: busy !== "",
                  title: up.title,
                  onClick: openUpgradeAuth
                }, busy === "upgrade" ? "生成链接中…" : up.label)
              : null,
            // 拉新路（关闭态整体不渲染）：必须能点，且必须是交换句式；只剩它一路时接主 CTA 样式
            inviteOk
              ? h("button", {
                  type: "button",
                  className: "dru-btn " + (up ? "dru-btn-ghost" : "dru-btn-primary"),
                  disabled: busy !== "",
                  title: inviteTitle,
                  onClick: function () { setView("invite"); loadInvite(); }
                }, inviteLabel)
              : null),
          // 交换说明只在拉新可用时出现（关闭态或纯升级态不该再讲拉新）
          inviteOk
            ? h("div", { className: "dru-dual-note" },
                "拉新这条路是", h("b", null, "交换"), "：对方", h("b", null, "用你的邀请链接注册新账号"), "，并在电脑上",
                h("b", null, "装好 dsh-remote-web 并上线"), "后，", h("b", null, r.days + " 天 PRO 自动到账"),
                "；只有你得奖，对方没有额外奖励（对方必须是还没注册过的新用户才计入）。",
                isSlow ? "会员按自然月计量，" + r.days + " 天是会员时长、不是额度。" : "")
            : null
        );
      }

      // ---------- 我的信息(个人中心) ----------
      function fmtDate(ts) {
        if (!ts) return "—";
        try { var d = new Date(Number(ts)); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); } catch (e) { return "—"; }
      }
      // 【0.6.11 删除】上面这里原本是 renderPlanDetail()：账号卡「更多」里的档位明细
      // （「PRO：5 Mbps · 20 GB/月，¥20/月」那一行 + 「当前：带宽 ≈N Mbps」）。
      // 用户约定：「插件面板里面不要展示『更多』里的 PRO 版本流量带宽，我看你把数字都展示出来了。
      // 在本地的设置面板里面，把这个功能删掉。」→ 整块连标题「套餐与额度」一起删掉。
      // 「更多」里只留下面那两个**折叠的营销入口**（升级 PRO / 带新用户换会员），用户仍要它们收在这里。
      // 🔒 顺带更强的一条不变量：整个面板从此不渲染任何 Mbps / GB / 价格数字
      //    （「已限速 / 不限速」仍由服务端 quota.limit_enabled / quota.max_mbps 驱动，但只给定性措辞）。
      /**
       * 🔧 安装/配对自检提示（2026-10-17）：node 半在 /dsh-remote/status 的 `setup` 里下发
       * `{ kind: ok|runtime_missing|pairing_missing|all_missing, text, detail, backup? }`。
       *
       * 由来：真机事故 —— 用户本机 `~/.dsh-remote` 被误删后，面板只显示模糊的"未运行"，
       * 用户不知道是"运行环境没了"还是"没登录"，最后手机端干等 47 秒才报错。
       * 所以这里**必须说清结论 + 给出下一步动作**，但绝不阻塞面板其它功能。
       */
      function renderSetupAlert() {
        var setup = (st && (st.setup || (st.connect && st.connect.setup))) || null;
        if (!setup || !setup.kind || setup.kind === "ok") return null;
        var backup = setup.backup && setup.backup.available ? setup.backup : null;
        return h("div", { className: "dru-restart-alert", role: "status", style: { marginBottom: 12 } },
          h("span", { className: "dru-restart-alert-icon" }, "🔧"),
          h("div", { style: { flex: "1" } },
            h("div", { className: "dru-restart-alert-title" }, setup.text || "运行环境需要处理"),
            setup.detail ? h("div", { className: "dru-restart-alert-sub" }, setup.detail) : null,
            backup ? h("div", { className: "dru-restart-alert-sub" }, backup.text || "检测到历史配对备份，可一键恢复") : null,
            h("div", { className: "dru-actions", style: { marginTop: 10 } },
              backup
                ? h("button", {
                    type: "button",
                    className: "dru-btn dru-btn-primary",
                    disabled: busy !== "",
                    onClick: function () {
                      var action = backup.action || {};
                      setBusy("setup");
                      post(action.path || "/dsh-remote/config/restore", action.body || {})
                        .then(function (body) {
                          if (body && body.ok) setMessage({ kind: "ok", text: "已恢复历史配对，正在重新启动 bridge…" });
                          else setMessage({ kind: "err", text: (body && body.error && body.error.message) || "恢复失败，请重试" });
                          if (body && body.connect) setSt(body); else refresh();
                        })
                        .catch(function (e) { setMessage({ kind: "err", text: "恢复失败: " + e.message }); })
                        .finally(function () { setBusy(""); });
                    }
                  }, busy === "setup" ? "恢复中…" : "恢复历史配对")
                : null,
              h("button", {
                type: "button",
                className: "dru-btn dru-btn-ghost",
                disabled: busy !== "",
                onClick: function () { refresh(); }
              }, "刷新状态")
            )
          )
        );
      }

      function renderAccount() {
        var a = account;
        var plan = a ? a.plan : "free";
        var source = a ? (a.plan_source || "plan") : "plan";
        var isMember = plan === "pro" || plan === "pro_max";
        var endsAt = a && (a.plan_ends_at || a.trial_expires_at) ? Number(a.plan_ends_at || a.trial_expires_at) : 0;
        var quotaPct = quota && quota.limit_enabled ? quota.percent : null;
        var quotaPctNum = Number(quotaPct);
        var planText;
        // 【0.6.10】首屏额度行：**不提档位、不提带宽数值**，只给一句中性的「还剩多少额度」。
        // 用户约定：「外面关于流量的说明，不要叫『流量剩余』，就说『剩余额度』；咱也别说它是『流量』，
        // 就说是『额度』」「那个地方也不要展示『Pro会员什么什么额度』、『普通用户什么什么额度』，
        // 首页面都不展示会员相关的信息」。
        // 数值仍然**只来自服务端下发**（quota-absent.test.mjs 的硬约束：服务端没说的限制一个字都不许编）：
        //   · 中继压根不提供额度（自建）→ 不编造任何限制，只说「未获取到额度信息」
        //   · 中继报告不限量         → 如实说明
        //   · 中继报告限量           → 显示剩余百分比（percent 是「已用」，剩余 = 100 - 已用）
        //   · 服务端只说限量、没给用量 → 不猜数字，只给状态句
        if (!isMember) {
          if (quota && quota.limit_enabled) {
            var remainText = (quotaPct !== null && isFinite(quotaPctNum))
              ? "剩余额度 " + Math.max(0, Math.round(100 - quotaPctNum)) + "%"
              : "额度用量未下发";
            // max_mbps 没下发而 limit_enabled 为真 → 服务端约定就是「正在限速」，如实说（定性，不带数值）
            planText = quota.max_mbps ? remainText : "已限速 · " + remainText;
          } else if (quota) {
            planText = "当前不限速、不限额度";
          } else {
            planText = "未获取到额度信息";
          }
        }
        else if (source === "trial") planText = "试用 PRO 会员 · 到期 " + fmtDate(a.trial_expires_at);
        else if (endsAt) planText = plan === "pro_max" ? "Pro Max 会员 · 到期 " + fmtDate(endsAt) : "PRO 会员 · 到期 " + fmtDate(endsAt);
        else planText = plan === "pro_max" ? "Pro Max 长期会员" : "PRO 长期会员";
        // 【0.6.9】「额度将尽 / 已被限速」判定：只依据服务端已下发的额度字段
        //   · limit_enabled 且 percent ≥ 80（接近用尽）
        //   · limit_enabled 但没下发 max_mbps（文案已显示「已限速」＝正在被限速）
        // 判断不了（quota 缺失、不限量、会员）→ 不显示，绝不误报。
        // 注意：会员（PRO / Pro Max）的额度不吃这条免费档判断，所以「升级」永远不会弹给付费用户，
        // 但连接偏慢那条（renderConnectBlock）对会员同样成立 —— 会员也会遇到慢，那时只剩拉新路。
        // （quotaPctNum 在上面额度文案处已算好，这里直接复用。）
        var quotaTight = !!(quota && quota.limit_enabled && !isMember &&
          ((isFinite(quotaPctNum) && quotaPctNum >= 80) || !quota.max_mbps));
        // 拉新关闭态（invite_rule.n / days = 0）→ 账号卡入口整体隐藏，不留点进去没内容的入口
        var invOff = inviteRuleOf().off;
        // 🎁 引导气泡是否在屏：活动没关 + 用户没关掉过。
        // 计算一次给按钮的 aria-describedby 用（气泡没渲染时不能指向不存在的 id）。
        var invTipOn = !invOff && !inviteTipDismissed;
        var invTipRule = invTipOn ? inviteRuleOf() : null;
        // 【0.6.10】营销入口「在哪一层」的四个开关（约定：新用户第一次看得见，用户关掉后收进「更多」）：
        // 2026-10-17 版式简化（业主：按钮太多、换行逻辑太多）：
        //   正面**只留一行三个按钮** —— 主行动（升级/续费）+ 用户反馈 + 「更多」；
        //   「带新用户换会员 / 修改密码 / 加入交流群」全部收进「更多」。
        // 位置稳定 > 首次曝光：入口永远在同一个地方，用户不用记"上次在哪"，也不再需要
        // mktFolded 那套"先摆正面、关过才收纳"的两层逻辑（气泡仍会提示一次，见 renderInviteTip）。
        return h("div", null,
          h("div", { className: "dru-user" },
            h("div", { className: "dru-avatar" }, (st.config.phone || "D").charAt(0).toUpperCase()),
            h("div", null,
              h("div", { className: "mail" }, st.config.phone),
              // 【0.6.10】首屏不再挂档位标签（用户约定：「首页面都不展示会员相关的信息」）。
              // 只给**已付费**用户留一个最小、非促销的状态字样（PRO / Pro Max —— 没有「会员」二字、
              // 没有额度、没有升级引导）：付费用户需要一眼看出自己是付费档，而下面那条状态行
              // （「PRO 会员 · 到期 …」）讲的是**功能性**的到期时间，不是营销。
              // 免费用户这里什么都不显示 —— 把「免费档」当标签挂在脸上，正是要减少的营销露出。
              isMember ? h("div", { className: "plan" }, plan === "pro_max" ? "Pro Max" : "PRO") : null
            ),
            // A3（2026-11-07）：退出登录统一放到**状态头右侧**（与「登录 / 注册」同一位置），
            // 账号弹层里不再重复一个同义按钮。
          ),
          // 额度状态：不限量说明 / 剩余额度百分比 / 会员到期日。
          // 首屏只说「还剩多少」，不提档位名、不写带宽数值（数值在下面「更多」里）。
          h("div", { className: "dru-status-line", style: { marginTop: 10 } },
            h("span", { className: "dru-dot " + (isMember ? "dru-dot-on" : "dru-dot-off") }),
            h("span", null, planText)
          ),
          // A2（2026-11-07 业主：账号弹层不要折叠）：弹层空间足够 → 所有功能**直接平铺**，
          // 不再有「更多」折叠体；一屏一个主操作（升级/续费仍是唯一 primary）。
          h("div", { className: "dru-actions dru-actions-wrap", style: { marginTop: 10 } },
            h("button", {
              type: "button", className: "dru-btn dru-btn-primary",
              style: { display: "inline-flex", alignItems: "center" }, disabled: busy !== "",
              onClick: openUpgradeAuth
            },
              busy === "upgrade" ? "生成链接中…" : (!isMember ? "升级 PRO" : source === "trial" ? "转正式 PRO" : "续费会员")),
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "", onClick: function () { setView("feedback"); } }, "用户反馈"),
            invOff ? null : h("button", {
              type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "",
              title: invTipRule ? "带 " + invTipRule.n + " 位新用户可得 " + invTipRule.days + " 天 PRO 会员" : "带新用户换会员",
              onClick: function () { setView("invite"); loadInvite(); }
            }, "带新用户换会员"),
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "", onClick: togglePwdForm }, pwdOpen ? "收起修改密码" : "修改密码"),
            community && community.qrcode
              ? h("button", {
                  type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "",
                  onClick: function () { setCommOpen(true); }
                }, "加入交流群")
              : null
          ),
          // 🎁 邀请引导气泡：紧跟按钮行（不遮挡按钮）。点 ✕ 只做"不再提示"，不再改变入口位置。
          renderInviteTip(),
          // 修改密码表单直接展开在平铺按钮下方（不再藏在折叠体里）
          pwdOpen ? renderResetPwdForm(false) : null,
        );
      }

      // ---------- 🔒 修改密码 / 忘记密码 共用重置表单（图形验证码 + 短信验证码 + 新密码≥8） ----------
      // fromLogin=false：账号卡「修改密码」手机号以当前登录账号为准（只读）；
      // fromLogin=true：登录卡「忘记密码」手机号预填登录输入、可改（成功后返回登录表单请用新密码登录）。
      function renderResetPwdForm(fromLogin) {
        // 隐私审计(2026-09):账号卡「修改密码」手机号只展示掩码;发送/重置时由服务端取本机账号真实号,
        // 浏览器端不再出现明文手机号。登录卡「忘记密码」为用户自行输入,原样使用。
        var curPhone = ((st && st.config && st.config.phone) || "");
        var ph = fromLogin ? phone : "";
        return h("div", { className: "dru-card", style: { marginTop: 10, border: "1px dashed var(--dru-border)" } },
          h("h3", null, fromLogin ? "忘记密码（短信重置）" : "🔒 修改密码（短信验证）"),
          h("div", { className: "dru-hint", style: { marginBottom: 8 } },
            fromLogin
              ? "手机号预填当前输入，可改为其它账号；" + PWD_RESET_WARN + "。"
              : PWD_RESET_WARN + "（E2EE 用新密码重新派生）。"),
          field("手机号", fromLogin
            ? input({ type: "tel", value: ph, placeholder: "11 位手机号", autoComplete: "tel", onChange: function (e) { setPhone(e.target.value); } })
            : h("input", { className: "dru-input", type: "tel", value: curPhone, disabled: true, readOnly: true, title: "以当前登录账号为准" })),
          field("图形验证码", h("div", { className: "dru-captcha" },
            input({ value: pwdCapTxt, placeholder: "图中数字", autoComplete: "off", inputMode: "numeric", maxLength: 6, onChange: function (e) { setPwdCapTxt(e.target.value); } }),
            h("div", { className: "dru-captcha-box", title: "看不清？点击刷新", onClick: function () { pwdLoadCaptcha(); }, dangerouslySetInnerHTML: pwdCap && pwdCap.svg && pwdCap.svg.indexOf("<svg") === 0 ? { __html: pwdCap.svg } : void 0 },
              pwdCap && pwdCap.svg && pwdCap.svg.indexOf("<svg") !== 0 ? pwdCap.svg : null)
          )),
          field("短信验证码", h("div", { className: "dru-captcha" },
            input({ value: pwdSms, placeholder: "6 位验证码", autoComplete: "off", inputMode: "numeric", maxLength: 6, onChange: function (e) { setPwdSms(e.target.value); } }),
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { flex: "none", padding: "0 14px" }, disabled: busy !== "", onClick: function () { sendPwdSms(ph); } }, pwdSmsBtn)
          )),
          field("新密码（至少 8 位）", input({ type: "password", value: pwdNew, minLength: 8, autoComplete: "new-password", placeholder: "至少 8 位", onChange: function (e) { setPwdNew(e.target.value); } })),
          h("div", { className: "dru-hint", style: { marginBottom: 8 } },
            fromLogin
              ? "重置成功后本机会退出登录（如有已保存的旧账号），请用新密码登录。"
              : "修改成功后，本机保存的旧密码会被清除并退出登录；请用新密码重新登录（登录会更新本机配置密码并重新启用远程访问与端到端加密）。"),
          h("button", { type: "button", className: "dru-btn dru-btn-danger", style: { width: "100%" }, disabled: busy !== "", onClick: function () { doResetPwd(ph, fromLogin); } },
            busy === "pwd-reset" ? "提交中…" : busy === "pwd-logout" ? "已重置，正在退出本地登录…" : (fromLogin ? "确认重置密码" : "确认修改密码")),
          fromLogin
            ? h("div", { style: { textAlign: "right", marginTop: 6 } },
                h("button", { type: "button", className: "dru-linkbtn", onClick: function () { togglePwdForm(); } }, "← 返回登录"))
            : null
        );
      }

      // ---------- 🎁 邀请视图（0.6.9 重排：交换大字 → 三步走 → 进度 → 邀请码/链接一键复制 → 折叠规则 → 记录） ----------
      /** 体面空态：图标 + 标题 + 说明 + 可选操作（替代过去"一行灰字了事"）。 */
      function emptyState(icon, title, sub, actions) {
        return h("div", { className: "dru-empty" },
          h("div", { className: "dru-empty-icon", "aria-hidden": "true" }, icon),
          h("div", { className: "dru-empty-title" }, title),
          sub ? h("div", { className: "dru-empty-sub" }, sub) : null,
          actions && actions.length ? h("div", { className: "dru-empty-actions" }, actions) : null
        );
      }
      /**
       * 一键复制按钮：成功后按钮自身变绿并显示「已复制」2 秒；失败则在按钮旁（同一个 .dru-copy-row）
       * 给出红字提示 —— 错误靠近出错位置，不让用户以为"点了没反应"。
       */
      function copyButton(key, text, label) {
        var ok = inviteCopied === key;
        return h("button", {
          type: "button",
          className: "dru-copy-btn" + (ok ? " copied" : ""),
          disabled: !text,
          "aria-label": label,
          onClick: function () {
            copyText(text).then(function (done) {
              if (!done) {
                setInviteCopied("");
                setInviteCopyErr({ kind: key, text: "复制失败：请手动选中上面的文字复制（浏览器可能限制了剪贴板权限）" });
                return;
              }
              setInviteCopyErr(null);
              setInviteCopied(key);
              later(function () { setInviteCopied(function (cur) { return cur === key ? "" : cur; }); }, 2000);
            });
          }
        }, ok ? "✅ 已复制" : label);
      }
      /** 邀请码 / 邀请链接的一行（标签 + 值 + 复制按钮 + 就近错误提示）。 */
      function copyRow(label, value, kind, hint) {
        var isCode = kind === "code";
        return h("div", { className: "dru-copy-row" },
          h("div", { className: "dru-copy-label" }, label),
          h("div", { className: "dru-copy-box" },
            h("span", { className: isCode ? "dru-code-val" : "dru-link-val" }, value),
            copyButton(kind, value, isCode ? "复制邀请码" : "复制邀请链接")
          ),
          hint ? h("div", { className: "dru-invite-sub", style: { marginTop: 6 } }, hint) : null,
          // 复制失败提示紧贴这一次操作的行（错误靠近出错位置）
          inviteCopyErr && inviteCopyErr.kind === kind
            ? h("div", { className: "dru-msg dru-msg-err", style: { marginTop: 6 } }, inviteCopyErr.text)
            : null
        );
      }
      /** 邀请记录里的新用户展示名：只用接口给的 invitee_phone（掩码），缺字段时降级，不编造。 */
      function inviteeName(r) {
        var phone = maskPhoneLike(r && r.invitee_phone);
        if (phone) return phone;
        var dev = r && r.device_id ? String(r.device_id) : "";
        if (dev) return "新用户（设备 " + (dev.length > 6 ? dev.slice(-6) : dev) + "）";
        return "新用户";
      }
      /** 一条邀请记录：谁 / 什么时候 / 是否已生效（时间或状态字段缺失时如实标注，不编造）。 */
      function renderInviteRecords(records, ruleN) {
        return h("div", null, records.map(function (r, i) {
          var ts = r && (r.created_at || r.bound_at || r.at);
          // 记录来自「有效邀请」接口：默认即已生效；若服务端给了 reward_granted:false → 标"待发放"
          var pending = r && r.reward_granted === false;
          return h("div", { key: (r && r.id != null ? String(r.id) : "rec-" + i), className: "dru-rec" },
            h("div", { className: "dru-rec-top" },
              h("span", { className: "dru-rec-who" }, inviteeName(r)),
              h("span", { className: "dru-rec-tag " + (pending ? "dru-rec-tag-wait" : "dru-rec-tag-ok") },
                pending ? "待发放奖励" : "已生效"),
              h("span", { className: "dru-rec-when" }, ts ? fmtDate(ts) : "时间未知")
            ),
            h("div", { className: "dru-rec-sub" },
              pending
                ? (ruleN > 0
                    ? "这位新用户已完成设备绑定，奖励按规则结算（每满 " + ruleN + " 位发放一次）。"
                    // 拉新关闭态：不引用具体结算规则（不能显示「每满 0 位」这种假承诺）
                    : "这位新用户已完成设备绑定；奖励结算以运营规则为准（活动当前未开放）。")
                : "这位新用户已完成电脑端安装并上线，已计入你的有效邀请。")
          );
        }));
      }
      /** 已到账奖励：每次奖励 = rule_days 天 PRO（时间字段缺失时只显示天数）。 */
      function renderInviteRewards(rewards, ruleDays) {
        if (!rewards.length) return null;
        return h("div", { className: "dru-copy-row" },
          h("div", { className: "dru-copy-label" }, "已到账奖励（" + rewards.length + " 次）"),
          h("div", null, rewards.map(function (r, i) {
            var days = r && (r.rule_days != null ? r.rule_days : ruleDays);
            var ts = r && (r.created_at || r.at);
            return h("div", { key: (r && r.id != null ? String(r.id) : "rw-" + i), className: "dru-rec" },
              h("div", { className: "dru-rec-top" },
                h("span", { className: "dru-rec-who" }, "+" + (days != null ? days : ruleDays) + " 天 PRO 会员"),
                h("span", { className: "dru-rec-tag dru-rec-tag-ok" }, "已到账"),
                h("span", { className: "dru-rec-when" }, ts ? fmtDate(ts) : "时间未提供")
              )
            );
          }))
        );
      }
      /**
       * 「我的邀请记录」卡：邀请视图与**拉新关闭态**共用。
       * 关闭态下这是唯一保留的卡片 —— 记录是历史事实（不承诺任何未来奖励），
       * 关上活动不该让用户看不到自己已经计入的有效邀请与已到账奖励。
       */
      function renderInviteRecordCard(records, rewards, validCount, ruleN, ruleDays, inviteErr, inviteLoading) {
        return card("我的邀请记录" + (inviteErr ? "" : "（" + validCount + "）"), [
          inviteLoading
            ? h("div", { className: "dru-invite-sub" }, "正在读取邀请记录…")
            : inviteErr
              ? h("div", null,
                  h("div", { className: "dru-msg dru-msg-err", style: { marginTop: 0 } }, "读取邀请记录失败：" + inviteErr),
                  h("div", { className: "dru-actions", style: { marginTop: 8 } },
                    h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: inviteLoading, onClick: loadInvite }, "重试")))
              : validCount === 0
                ? emptyState("📨", "还没有新用户通过你的链接进来",
                    "把上面的邀请链接发给一位还没注册过的新用户：对方注册 + 在电脑上装好 dsh-remote-web 并上线后，会自动出现在这里。")
                : h("div", null, [
                    h("div", { className: "dru-rec-head" },
                      h("span", { style: { flex: "1" } }, "新用户"),
                      h("span", null, "状态"),
                      h("span", null, "时间")),
                    renderInviteRecords(records, ruleN),
                    renderInviteRewards(rewards, ruleDays),
                    h("div", { className: "dru-invite-sub", style: { marginTop: 6 } },
                      "名单里的新用户都已完成电脑端安装并上线，所以都算有效邀请。")
                  ])
        ]);
      }
      /** 活动规则：默认折叠，点开才显示（层级清晰，不再和奖励说明挤在一堆小字里）。 */
      function renderInviteRules(n, days) {
        return h("div", { className: "dru-card" },
          h("button", {
            type: "button",
            className: "dru-disclose",
            "aria-expanded": inviteRulesOpen ? "true" : "false",
            onClick: function () { setInviteRulesOpen(!inviteRulesOpen); }
          },
            h("span", null, "活动规则"),
            h("span", { className: "dru-disclose-caret" }, inviteRulesOpen ? "收起 ▲" : "展开 ▼")
          ),
          inviteRulesOpen
            ? h("ol", { className: "dru-rules" }, [
                h("li", null, "这是", h("b", null, "交换"), "：你带新用户，平台给你会员时长 —— 每带 ", h("b", null, n + " 位新用户"), "，你得 ", h("b", null, days + " 天 PRO"), "。"),
                h("li", null, h("b", null, "只有新注册账号才计入"), "：对方必须是还没注册过的新用户，且通过你的邀请链接注册（或在注册时填写你的邀请码），才与你绑定邀请关系。"),
                h("li", null, "对方还要在这台电脑上", h("b", null, "装好 dsh-remote-web 并成功上线"), "，才计入 1 位", h("b", null, "有效邀请"), "；同一位新用户只计一次。"),
                h("li", null, h("b", null, "奖励只发给邀请人"), "：你得 ", h("b", null, days + " 天 PRO"), "，被邀请的新用户没有额外的邀请奖励（注册送礼与邀请无关）。"),
                h("li", null, "奖励自动到账，无需申请：可在「我的邀请记录」下方看到「已到账奖励」，在原到期时间上顺延（已是长期会员则保持长期）。"),
                h("li", null, h("b", null, days + " 天是会员时长、不是额度"), "：会员额度按自然月计量，天数是按天顺延的会员有效期。"),
                h("li", null, "邀请码与邀请链接长期有效，随时可在本页复制；新用户解绑或重装设备不会撤回已计入的邀请。"),
                h("li", null, "规则与数值以本页面显示的为准（运营可能调整活动力度）。")
              ])
            : null
        );
      }

      function renderInvite() {
        var inv = inviteRuleOf();
        var ruleN = inv.n;
        var ruleDays = inv.days;
        var trialDays = Number(pub && pub.trial_days) > 0 ? Number(pub.trial_days) : 0; // 注册送礼（关闭时不下发/为 0）
        var code = (account && account.invite_code) || "";
        var base = (st && st.remoteUrl) || (pub && pub.app_url) || "https://dsh.ruichengai.com:13443/app/";
        var link = code ? base.replace(/\/+$/, "") + "/?invite=" + encodeURIComponent(code) : "";
        var loggedInSaaS = !!(st && st.config && st.config.phone);
        var records = (inviteData && inviteData.records) || [];
        var rewards = (inviteData && inviteData.rewards) || [];
        var validCount = records.length;
        // 进度：每 ruleN 位结算一次（与后端 onDeviceBound 的 floor(total/n) 语义一致）
        var toward = ruleN > 0 ? validCount % ruleN : 0;
        var nextGap = toward === 0 ? ruleN : ruleN - toward;
        var pct = ruleN > 0 ? Math.round((toward / ruleN) * 100) : 0;
        var copyLink = function () {
          copyText(link).then(function (done) {
            if (!done) { setInviteCopied(""); setInviteCopyErr("复制失败：请长按/手动选中上面的链接复制"); return; }
            setInviteCopyErr(null);
            setInviteCopied("link");
            later(function () { setInviteCopied(""); }, 2000);
          });
        };

        // ── 拉新关闭态（invite_rule.n / days 配成 0）──────────────────────────────
        // 邀请卡**整卡不渲染**：不显示「带 0 位新用户 → 0 天 PRO」，也不留只有一个复制按钮的空壳；
        // 邀请码/邀请链接（拉新的工具）与活动规则（引用 n/days）一并收起。
        // 只保留「我的邀请记录」——那是**历史事实**，不是承诺，且关闭活动不该让用户看不到自己已计入的记录。
        // 这一页在关闭态下正常也进不来（所有入口都隐藏了），此处是防御性渲染（例如停留在本页时配置刷成关闭）。
        if (inv.off) {
          return h("div", null,
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { width: "100%" }, onClick: function () { setView("home"); } }, "← 返回账号"),
            card("🎁 带新用户换会员时长 · 当前未开放", [
              h("div", { className: "dru-invite-sub" },
                "运营已暂时关闭「带新用户换会员时长」活动，所以这里不再显示邀请链接与奖励进度。"),
              h("div", { className: "dru-invite-sub", style: { marginTop: 8 } },
                "你已有的历史记录不受影响（下方「我的邀请记录」仍可查看）；重新开放后本页会自动恢复。")
            ]),
            loggedInSaaS
              ? renderInviteRecordCard(records, rewards, validCount, 0, ruleDays, inviteErr, inviteLoading)
              : null,
            message ? h("div", { className: "dru-msg dru-msg-" + message.kind }, message.text) : null
          );
        }

        return h("div", null,
          h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { width: "100%" }, onClick: function () { setView("home"); } }, "← 返回账号"),

          // ① 交换是什么（大字：带 N 位新用户 → 得 M 天 PRO；一句人话说清条件与「只有你得奖」）
          card("🎁 带新用户，换会员时长", [
            h("div", { className: "dru-invite-hero" },
              "带 ", h("em", null, ruleN + " 位"), "新用户 → 得 ", h("em", null, ruleDays + " 天 PRO")),
            h("div", { className: "dru-invite-sub" },
              "这是一次交换：新用户", h("b", null, "用你的邀请链接注册新账号"), "，并在电脑上",
              h("b", null, "装好 dsh-remote-web 并上线"), "后，", ruleDays + " 天 PRO ",
              "自动到账（每满 " + ruleN + " 位结算一次，会员天数可累加）；",
              h("b", null, "只有你得奖"),
              trialDays > 0
                ? "，新用户自己注册即得 " + trialDays + " 天 PRO 试用，不用邀请也一样。"
                : "，新用户没有额外的邀请奖励（必须是还没注册过的新用户才计入）。"),
            // 三步走：把「怎么带」讲到不需要思考（① 复制 → ② 发给没注册过的新用户 → ③ 对方上线即到账）
            h("ol", { className: "dru-steps" }, [
              h("li", null, "复制", h("b", null, "你的专属邀请链接"), "（下方「我的邀请链接」，点一下就复制）。"),
              h("li", null, "发给一位", h("b", null, "还没注册过的新用户"), "（对方注册时自动带上你的邀请码）。"),
              h("li", null, "他注册新账号 + 在电脑上装好 dsh-remote-web 并上线 → ", h("b", null, ruleDays + " 天 PRO 自动到账"), "。")
            ]),
            // 进度：已带来 / 已到账 / 还差几位（数据全部来自接口，未登录或未加载时不编造数字）
            loggedInSaaS
              ? h("div", { className: "dru-invite-prog" },
                  h("div", { className: "dru-invite-prog-top" },
                    h("span", null, "已带来 ", h("span", { className: "n" }, String(validCount)), " 位新用户"),
                    inviteErr ? null : h("span", null, "已到账 " + rewards.length + " 次（每次 " + ruleDays + " 天）")
                  ),
                  h("div", { className: "dru-invite-bar", role: "img", "aria-label": "距离下一次奖励的进度" },
                    h("div", { className: "dru-invite-bar-fill", style: { width: pct + "%" } })),
                  h("div", { className: "dru-invite-next" },
                    inviteLoading
                      ? "正在读取你的邀请记录…"
                      : "本轮已累计 " + toward + "/" + ruleN + " 位，再带 " + nextGap + " 位新用户即可获得下一次 " + ruleDays + " 天 PRO。")
                )
              : null,
            // ② 我的邀请码 / 邀请链接（一键复制）
            code
              ? h("div", null,
                  copyRow("我的邀请码", code, "code", "新用户注册时填这个码，或直接用下面的邀请链接（自动带上）。"),
                  copyRow("我的邀请链接", link, "link", "链接较长，可一键复制后发给还没注册过的新用户；对方打开即进入注册页。")
                )
              : loggedInSaaS
                ? h("div", { style: { marginTop: 10 } },
                    emptyState("🎫", "正在为你生成专属邀请码",
                      "邀请码绑定你的手机号账号：新用户通过它注册后，奖励会自动记到这个账号上。（偶尔需要手动获取一次）",
                      [h("button", {
                        type: "button",
                        className: "dru-btn dru-btn-primary",
                        disabled: busy !== "",
                        onClick: function () {
                          setBusy("invite-refresh");
                          api("/dsh-remote/account").then(function (b) {
                            if (b && b.ok && b.account && b.account.invite_code) { setAccount(b.account); setMsg("ok", "邀请码已生成，可一键复制"); }
                            else setMsg("err", "获取邀请码失败：请稍后重试（若仍未登录，请先在「🔑 账号」登录）");
                          }).catch(function (e) { setMsg("err", "获取邀请码失败：" + e.message); })
                            .finally(function () { setBusy(""); });
                        }
                      }, busy === "invite-refresh" ? "生成中…" : "获取我的邀请码")])
                  )
                : h("div", { style: { marginTop: 10 } },
                    emptyState("🔑", "登录后即可获得你的专属邀请码",
                      "邀请码绑定你的手机号账号：新用户通过它注册后，奖励会自动记到这个账号上。登录后回到本页即可复制分享。",
                      [h("button", { type: "button", className: "dru-btn dru-btn-primary", onClick: function () { setView("home"); } }, "去登录")])
                  )
          ]),

          // ③ 邀请记录（谁 / 什么时候 / 是否已生效）
          loggedInSaaS
            ? renderInviteRecordCard(records, rewards, validCount, ruleN, ruleDays, inviteErr, inviteLoading)
            : null,

          // ④ 活动规则（默认折叠）
          renderInviteRules(ruleN, ruleDays),

          // 复制失败等就地提示见各 copyRow（错误靠近出错位置）
          message ? h("div", { className: "dru-msg dru-msg-" + message.kind }, message.text) : null
        );
      }

      // ---------- 反馈视图(独立页,带返回) ----------
      function renderFeedback() {
        return h("div", null,
          h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { width: "100%" }, onClick: function () { setIaFbHint(""); setView("home"); } }, "← 返回"),
          // 带过来的上下文提示（例如从「飞书即将支持 → 告诉我，优先支持」过来时的那句引导）；
          // 离开反馈视图时清空（它在 setView("home") 的返回按钮里一并清掉）。
          iaFbHint ? h("div", { className: "dru-msg dru-msg-ok" }, iaFbHint) : null,
          h(FeedbackCard, null)
        );
      }

      // ---------- 📱 远程访问卡：一次性访问地址 / 二维码 / 状态行 ----------
      function renderAccessCard() {
        var hasKey = !!(akey && akey.url);
        var expMs = akey ? toMs(akey.expires_at) : 0;
        var remainMs = expMs ? expMs - nowTick : 0;
        var loggedInSaaS = !!(st && st.config && st.config.phone);
        // 状态行优先用连接阶段文案（node 半下发的 user-facing 文案）：
        // 「正在准备运行环境（首次约 1~2 分钟）… / 正在启动 Bridge… / 正在连接中继… / 已连接 ✅ …」；
        // 旧版 host 没有 connect 字段 → 完全回退到原来的 running 文案（既有行为不变）。
        // 锁定态的状态行不能沿用 CONNECT_TEXT.error（"连接失败，请按下方提示处理"）：用户会以为是自己网络/软件坏了。
        var connLocked = Boolean(connInfo && connInfo.locked);
        var statusTxt = st === null
          ? "查询中…"
          : !loggedInSaaS
            ? "请先登录（下方账号卡片）后启用远程访问"
            : connInfo
              ? (connLocked ? "本机已被锁定（当前套餐设备额度已满，升级 Pro Max 或解绑其他设备后自动恢复）" : connText)
              : serviceRunning ? "已连接（可远程访问）" : "等待设备连接";
        var dotOn = loggedInSaaS ? (connInfo ? connOnline : serviceRunning) : false;
        var dotCls = "dru-dot " + (dotOn ? "dru-dot-on" : "dru-dot-off");
        // 【0.7.10】「设备连上即出二维码」的另一半：**没连上就别出**（见 canShowAccessKey）。
        // 旧 node 半 / 首轮轮询未回来时 canScan=true，行为与改动前一致。
        var canScan = canShowAccessKey(connInfo);
        var showKey = hasKey && canScan;
        var appMode = showKey && appPair && appPair.phone === phoneKey;
        var appQr = appMode && appPair.expires > nowTick && appPair.qr;
        // 手机端地址（用于"不扫码也能用"的第二种入口）：node 半 /status 下发的 remoteUrl（= app_url），
        // 旧 host 没有这个字段时只用既有兜底，绝不硬编码域名。
        var appUrl = String((st && st.remoteUrl) || (pub && pub.app_url) || "");
        // 是否已经有一台手机登录过这台电脑（= 激活真的发生了）。只认未取消配对的会话。
        // 这是「设备 online 但手机从未登录」（生产 C1 129 人）唯一可由面板侧观测的完成信号。
        var activeSessions = (devSessions || []).filter(function (s) { return s && !s.revoked_at; });
        var activated = activeSessions.length > 0;
        var lastActiveAt = activeSessions.reduce(function (a, s) {
          var t = toMs(s && s.last_seen_at) || toMs(s && s.created_at) || 0;
          return t > a ? t : a;
        }, 0);

        /**
         * 【0.7.10】「3 步用上手机」激活引导 —— 放在「📱 远程访问」卡最顶部（置顶于状态 chip 之前）。
         *
         * 为什么加这块（2026-11 复盘，业主原话「设备连上即出二维码，先确认一下」）：
         *   二维码链路其实**早就有**（access-key → qr_data_url → 25s 自动轮换 → 在线自动重取），
         *   缺的不是功能，是**收尾**：安装引导停在「注册/登录手机号」，用户在电脑端登录完就以为结束了，
         *   而二维码只存在于这个面板里、且不知道要拿手机来扫 —— 于是 129 人设备在线却从未在手机端登录。
         * 这段只做一件事：把「现在该拿手机做什么」写在第一屏，并用 mobile_sessions 自动确认完成。
         *
         * 状态机（只用既有 state，不新增 hook）：
         *   · 未登录 / 故障 / 锁定 → 不渲染（交给账号卡与连接块，避免两处抢话）；
         *   · 已激活（存在未取消配对的手机会话）→ 一行绿色「已激活」；
         *   · 其余 → 三步：① 本机连接（自动）② 手机扫码/复制链接 ③ 手机打开即完成（自动确认）。
         */
        function renderActivationGuide() {
          if (!loggedInSaaS) return null;
          if (connPhase === "error" || connLocked) return null;
          if (activated) {
            return h("div", { className: "dru-activation-guide dru-activation-done" },
              h("div", { className: "dru-activation-title" }, "✅ 已激活：手机已经登录过这台电脑"),
              h("div", { className: "dru-hint" },
                (lastActiveAt ? "最近活跃 " + fmtDT(lastActiveAt) + "。" : "")
                + "要给另一台手机用，扫下方二维码或复制链接即可（同一台手机重复扫只更新授权，不新增设备）。")
            );
          }
          var rows = [];
          rows.push(h("div", { className: "dru-activation-step" },
            h("span", { className: "dru-activation-n" + (connOnline ? " dru-activation-n-ok" : "") }, connOnline ? "✓" : "1"),
            h("span", null, connOnline
              ? "本机已连接（设备已注册到中继）"
              : "本机正在自动连接：" + (connText || "准备中…") + "（不用操作，连上后这一步会变成 ✓）")));
          rows.push(h("div", { className: "dru-activation-step" },
            h("span", { className: "dru-activation-n" }, "2"),
            h("span", null, showKey
              ? "用手机摄像头/微信扫下面的二维码；或点「复制」把链接发到手机上打开"
              : "连上后这里会自动出现二维码/链接（不用刷新页面）")));
          if (showKey) {
            rows.push(h("div", { className: "dru-activation-actions" },
              h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: akeyBusy, onClick: copyKeyUrl },
                copiedKey ? "✅ 已复制，发到手机打开即可" : "📋 复制链接发到手机"),
              h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: akeyBusy, onClick: openKeyUrl }, "直接打开")));
          }
          if (appUrl && /^https?:\/\//i.test(appUrl)) {
            rows.push(h("div", { className: "dru-activation-alt" },
              "不扫码也可以：手机浏览器打开 " + appUrl + " ，用同一手机号登录后在设备列表里选这台电脑。"));
          }
          rows.push(h("div", { className: "dru-activation-step" },
            h("span", { className: "dru-activation-n" }, "3"),
            h("span", null, "手机打开后即完成登录 —— 这一步不用做任何事，成功后这里会自动变成 ✅")));
          return h("div", { className: "dru-activation-guide" },
            h("div", { className: "dru-activation-title" }, "📲 3 步用上手机"),
            rows);
        }

        // 【0.6.9】「连接偏慢」判定（只用既有字段 + 本地计时，不新增/不假设后端字段）：
        //   ① 服务端下发 attempts ≥ 3（已经自动重试多次）；② 阶段文案里出现限速/带宽/较慢类提示；
        //   ③ 本地观察到「非 online 阶段持续 ≥ SLOW_CONNECT_HINT_MS」。
        // 连上（online）或未登录即清零；三者都不成立 → 不显示任何邀请入口（宁可不显示，也不误报）。
        if (!loggedInSaaS || connPhase === "online") slowConnTrack.since = 0;
        else if (!slowConnTrack.since) slowConnTrack.since = Date.now();
        var connSlowText = String(connText || "") + " " + String((connInfo && connInfo.detail) || "");
        var connSlow = loggedInSaaS && !!connInfo && connPhase !== "online" &&
          (Number(connInfo.attempts) >= 3 ||
            /限速|带宽|较慢|拥堵|拥塞/.test(connSlowText) ||
            (slowConnTrack.since > 0 && Date.now() - slowConnTrack.since >= SLOW_CONNECT_HINT_MS));

        /**
         * 连接阶段区块：把「环境 → bridge 进程 → 中继注册」的自动推进过程如实展示出来，
         * 面向非技术用户——非 online 阶段一律说明「正在自动进行，无需操作」；
         * 只有失败（error）才给可操作项：重试 / 复制诊断信息 / 日志路径，绝不出现死胡同。
         */
        /**
         * 🧾 故障上报 / 让 DeepSeek 帮我修（0.6.12）
         * 产品原则：绝不后台自动上传日志 —— 这里全部由用户主动触发，且**先把要发的内容摊开给他看**。
         */
        function renderDiagTools() {
          var rows = [];
          if (diagMsg) {
            rows.push(h("div", { className: "dru-msg" + (diagMsg.kind ? " dru-msg-" + diagMsg.kind : ""), style: { marginTop: 6 } }, diagMsg.text));
          }
          if (diagView === null) {
            rows.push(h("div", { className: "dru-actions", style: { marginTop: 8 } },
              h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "" || diagBusy !== "", onClick: openDiagReport },
                diagBusy === "bundle" ? "准备中…" : "🧾 上报故障给开发者"),
              h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "" || diagBusy !== "", onClick: openFixPrompt },
                diagBusy === "prompt" ? "准备中…" : "🛠 让 DeepSeek 帮我修")));
            rows.push(h("div", { className: "dru-hint", style: { marginTop: 4 } },
              "「上报」会先让你看到将要发送的全部内容（可写描述、可取消附带日志），你确认后才发给我们；"
              + "「帮我修」会给你一段提示词，让电脑上的 DeepSeek Harness 自己排查并修复。"));
            return h("div", null, rows);
          }
          if (diagView === "report") {
            var preview = diagBundle ? (diagBundle.summary + (diagBundle.parts && diagBundle.parts.length ? "\n\n" + diagBundle.parts.join("\n\n") : "")) : "";
            rows.push(h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "下面就是**将要发送**的全部内容（可先改成你愿意分享的样子；手机号与密钥已自动隐去）："));
            rows.push(h("pre", {
              style: { margin: "6px 0 0", padding: "8px 10px", maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12, lineHeight: 1.5, background: "var(--dru-surface-2)", border: "1px solid var(--dru-border-ctl)", borderRadius: 8 },
            }, diagBusy === "bundle" ? "正在准备…" : (preview || "（暂无内容）")));
            rows.push(h("textarea", {
              className: "dru-fb-textarea", style: { marginTop: 6 }, maxLength: 600, value: diagNote,
              placeholder: "用一句话说说你遇到的问题（可选，但很有帮助）",
              onChange: function (e) { setDiagNote(e.target.value); },
            }));
            rows.push(h("label", { className: "dru-hint", style: { display: "block", marginTop: 6, cursor: "pointer" } },
              h("input", { type: "checkbox", checked: diagAttachLogs, onChange: function (e) { setDiagAttachLogs(e.target.checked); } }),
              " 附带两个日志的末尾（不含手机号/密码/令牌）"));
            rows.push(h("div", { className: "dru-actions", style: { marginTop: 8 } },
              h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: diagBusy !== "" || !diagBundle, onClick: function () { submitDiagReport(); } },
                diagBusy === "report" ? "上报中…" : "确认上报"),
              h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: diagBusy !== "", onClick: function () { setDiagView(null); setDiagMsg(null); } }, "取消")));
            return h("div", null, rows);
          }
          // fix：复制提示词 → 本机 DSH 自己修 → 把结论报告贴回来（可选回传给我们）
          var promptText = (fixPrompt && fixPrompt.prompt) || "";
          rows.push(h("div", { className: "dru-hint", style: { marginTop: 6 } },
            "① 复制下面的提示词；② 粘到电脑上的 DeepSeek Harness 里发送，它会自己检查并修复；③ 把它给出的结论报告贴回下面，回传给我们（可选）。"));
          rows.push(h("pre", {
            style: { margin: "6px 0 0", padding: "8px 10px", maxHeight: 200, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 12, lineHeight: 1.5, background: "var(--dru-surface-2)", border: "1px solid var(--dru-border-ctl)", borderRadius: 8 },
          }, diagBusy === "prompt" ? "正在准备…" : (promptText || "（暂无内容）")));
          rows.push(h("div", { className: "dru-actions", style: { marginTop: 6 } },
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: !promptText, onClick: copyFixPrompt }, "📋 复制提示词")));
          rows.push(h("textarea", {
            className: "dru-fb-textarea", style: { marginTop: 6 }, maxLength: 20000, value: fixReport,
            placeholder: "把 DeepSeek Harness 给出的「结论报告」整段贴到这里，我们一起看",
            onChange: function (e) { setFixReport(e.target.value); },
          }));
          rows.push(h("div", { className: "dru-actions", style: { marginTop: 8 } },
            h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: diagBusy !== "" || !fixReport.trim(), onClick: function () { submitDiagReport({ report: fixReport, note: diagNote || "（来自「让 DeepSeek 帮我修」的回传报告）" }); } },
              diagBusy === "report" ? "回传中…" : "回传结论报告"),
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: diagBusy !== "", onClick: function () { setDiagView(null); setDiagMsg(null); } }, "取消")));
          return h("div", null, rows);
        }

        /**
         * 锁定态的主行动：「🚀 升级 Pro Max」。
         * 链接从云端账号信息派生（public-config 的 app_url / 面板已拿到的 remoteUrl → origin + /app/promo），
         * **不硬编码域名**；派生不出地址（未登录/取配置失败）时退回既有「带登录态升级」通道。
         */
        function openLockedUpgrade() {
          var promo = "";
          try { promo = upgradePromoUrlOf((st && st.remoteUrl) || (pub && pub.app_url)); } catch (e) { promo = ""; }
          if (promo) {
            try { window.open(promo, "_blank", "noopener"); } catch (e2) { /* 弹窗被拦截：下面给提示 */ }
            return;
          }
          try { openUpgradeAuth(); } catch (e3) {
            try { setMessage({ kind: "err", text: "打开升级页失败，请在手机端「我的 → 升级 Pro Max」完成升级" }); } catch (e4) { /* 忽略 */ }
          }
        }
        function renderConnectBlock() {
          if (!loggedInSaaS || !connInfo) return null;
          var phase = connInfo.phase || "";
          if (phase === "online") {
            return h("div", { className: "dru-meta", style: { marginTop: 6 } },
              connInfo.registerSource === "account_api" || connInfo.registerSource === "account" || connInfo.registerSource === "state_account"
                ? "设备已登记到你的账号：手机端「设备列表」可以看到这台电脑。"
                : "设备已注册到中继：手机端扫码或打开链接即可进入这台电脑。");
          }
          // 锁定态（契约 §8.1）：设备被超额锁定 ≠ 普通故障 —— bridge 活着并在 30s 轮询等解锁，
          // 所以文案给「升级 / 解绑」两条出路，主行动是升级按钮，且**不显示"自动重试 N 次"**（那会暗示死循环）。
          var lockedInfo = connInfo.locked && typeof connInfo.locked === "object" ? connInfo.locked : null;
          var isLocked = Boolean(lockedInfo) || Boolean(connError && connError.code === "device_locked");
          var rows = [];
          if (phase === "error") {
            rows.push(h("div", { className: "dru-msg dru-msg-err", style: { marginTop: 6 } },
              (isLocked ? "🔒 " : "⚠️ ") + ((connError && connError.message) || connText)));
            // 【0.7.10】失败分档：把「哪一类问题 + 该点哪个按钮」写在错误原文之前。
            // 原始 message/detail 是给诊断用的（含 launchd/pgrep/EADDRINUSE 这类术语），
            // 非技术用户读不出下一步 —— 生产里 win32 占 install_failed 95.9%，失败原因集中在
            // 端口占用 / 权限 / PATH(npx) / Node 缺失 / 上游(dsh web)不通 / 设备被锁这几类。
            var cls = isLocked ? null : classifyConnectFailure(connInfo);
            if (cls) {
              rows.push(h("div", { className: "dru-fail-class" },
                h("div", { className: "dru-fail-class-title" }, "🔧 原因判断：" + cls.title),
                h("div", { className: "dru-fail-class-hint" }, cls.hint)));
            }
            if (connInfo.detail) rows.push(h("div", { className: "dru-hint", style: { marginTop: 4 } }, connInfo.detail));
            if (!isLocked && connInfo.nextRetryInMs > 0) {
              rows.push(h("div", { className: "dru-hint", style: { marginTop: 4 } },
                "已自动重试 " + (connInfo.attempts || 0) + " 次，约 " + Math.ceil(connInfo.nextRetryInMs / 1000) + " 秒后自动再试（也可以点下面按钮立刻重试）"));
            }
            if (isLocked) {
              // 主行动：升级 Pro Max（红色错误条里最该点的就是它）
              rows.push(h("div", { className: "dru-actions", style: { marginTop: 8 } },
                h("button", { type: "button", className: "dru-btn dru-btn-primary", onClick: openLockedUpgrade }, "🚀 升级 Pro Max"),
                h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: copyDiagnostics }, copiedDiag ? "已复制" : "复制诊断信息")));
            } else {
              // 主行动按分档给：能靠重装解决的 → 「一键修复 / 重装运行环境」（与「版本与更新」卡同一个动作，
              // 但放在失败原因旁边，用户不必往下翻找）；上游不通/绑定上限 → 「重试」为主，修复为次。
              var primaryIsRepair = !cls || cls.repair === true;
              rows.push(h("div", { className: "dru-actions", style: { marginTop: 8 } },
                primaryIsRepair
                  ? h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: busy !== "", onClick: repairConnect }, busy === "connect-repair" ? "修复中…" : "🔧 一键修复 / 重装运行环境")
                  : h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: busy !== "", onClick: retryConnect }, busy === "connect-retry" ? "重试中…" : "重试"),
                // 「重试」只在修复是主行动时作为次行动出现 —— 否则会和主按钮重复两个同名按钮。
                primaryIsRepair
                  ? h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "", onClick: retryConnect }, busy === "connect-retry" ? "重试中…" : "重试")
                  : null,
                h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: copyDiagnostics }, copiedDiag ? "已复制" : "复制诊断信息")));
            }
            rows.push(h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "查看日志：后台服务 " + (connInfo.logPath || "") + " ，安装 " + (connInfo.installLogPath || "") + "（把「复制诊断信息」的内容发给客服可加速定位）"));
            var diagToolsErr = renderDiagTools();
            if (diagToolsErr) rows.push(h("div", { style: { marginTop: 8, borderTop: "1px dashed var(--dru-border-ctl)", paddingTop: 8 } }, diagToolsErr));
            return h("div", null, rows);
          }
          // 非错误阶段：只解释「正在自动做什么」，并说明不需要任何操作
          if (connInfo.detail) rows.push(h("div", { className: "dru-hint", style: { marginTop: 6 } }, connInfo.detail));
          if (connInfo.installing || phase === "no_runtime") {
            rows.push(h("div", { className: "dru-hint", style: { marginTop: 4 } },
              "首次安装会自动下载并配置，期间请不要关闭 DeepSeek；装完会自动启动后台服务，无需任何操作。"));
          }
          if (connInfo.deviceId) rows.push(h("div", { className: "dru-meta" }, "设备 ID：" + connInfo.deviceId));
          // 【0.6.9】连接明显偏慢时的 🔀 双路块（不打断、不弹窗）：把「等」变成一次选择 ——
          // 升级带宽（转化）or 带新用户换会员时长（拉新，会员同样走这条）。
          // 判定只用既有字段 —— 服务端重试次数 attempts≥3、或阶段文案里出现限速/带宽/较慢类提示、
          // 或本地观察「非 online 阶段持续 ≥90s」。判断不了就不显示（宁可不出现，也不误报）。
          // 放在「立即重试 / 复制诊断信息」之上：先给选择，再给重试（重试仍在，不是死胡同）。
          // 拉新关闭 + 已是 Pro Max 时 renderDualPath 返回 null → 这块自然不出现（不会留空壳）。
          if (connSlow) {
            var dualSlow = renderDualPath("slow");
            if (dualSlow) rows.push(dualSlow);
          }
          rows.push(h("div", { className: "dru-actions", style: { marginTop: 8 } },
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: busy !== "", onClick: retryConnect }, busy === "connect-retry" ? "立即重试中…" : "立即重试"),
            h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: copyDiagnostics }, copiedDiag ? "已复制" : "复制诊断信息")));
          var diagTools = renderDiagTools();
          if (diagTools) rows.push(h("div", { style: { marginTop: 8, borderTop: "1px dashed var(--dru-border-ctl)", paddingTop: 8 } }, diagTools));
          return h("div", null, rows);
        }
        // Phase-5:端到端加密(E2EE)状态行 —— 未登录/旧 host 未下发 e2ee 一律不渲染
        // （桌面宽屏与手机镜像共用同一面板：纯文字状态行、不弹层不打扰）；启用=绿点绿字（🔒已启用），
        // 未启用=灰字 + 中性原因文案（回退普通 HTTPS 连接，不宣称“灰度等待”）。
        function renderE2eeBadge() {
          if (!loggedInSaaS) return null;
          var e = describeE2ee(st && st.service && st.service.e2ee);
          if (!e) return null;
          return h("div", { className: "dru-e2ee-line" + (e.kind === "ok" ? " ok" : "") },
            h("span", { className: "dru-dot " + (e.kind === "ok" ? "dru-dot-on" : "dru-dot-off") }),
            h("span", null, e.text));
        }
        // A1（2026-11-07 业主截图指出）：正文里别再重复「远程访问」标题 —— 设置页顶部已有标题，
        // 弹层标题也已经写了「手机访问」；这里只保留内容卡片。
        return h("div", { className: "dru-card" }, [
          // 【0.7.10】激活引导置顶：二维码链路的**收尾**（见 renderActivationGuide 的长注释）。
          // 放在状态 chip 之前 = 「设备连上后第一屏看到的就是拿手机做什么」，而不是先读一堆技术状态。
          appMode ? null : renderActivationGuide(),
          // 【0.6.18 面板重排】状态性描述（连接状态 + E2EE）从"各自独占一行"收敛成**一行内的 chip**：
          //   · 用 flex-wrap 而不是硬挤：窄屏（手机镜像页也是同一份面板）自动换行，绝不横向溢出；
          //   · 文字标签始终在（点 + 文案），颜色只是辅助，不靠颜色单独表意；
          //   · `.dru-e2ee-line` 这个 class **必须保留**（remote-access-ui.test.mjs 按它定位）。
          // E2EE 徽标仍留在这一层而不是搬进右列：未生成访问链接（hasKey=false）时右列不存在，
          // 搬过去会让"服务端说加密已开"这条信息凭空消失。
          h("div", { className: "dru-chiprow" },
            h("span", { className: "dru-chip" },
              h("span", { className: dotCls, "aria-hidden": "true" }),
              h("span", null, statusTxt)
            ),
            // 📶 网络延迟 chip：数字来自**既有** /status 请求的往返耗时（refresh + 30s 轮询），
            //    没有样本时显示「测速中…」而不是 0ms（见 netLatText）。
            h("span", { className: "dru-chip dru-net-chip", title: "最近一次面板请求的往返耗时（不额外测速）" },
              h("span", { "aria-hidden": "true" }, "📶"),
              h("span", null, netLatText())
            ),
            renderE2eeBadge()
          ),
          renderConnectBlock(),
          akeyMsg
            ? h("div", { className: "dru-msg dru-msg-" + akeyMsg.kind, style: { marginTop: 8 } },
                akeyMsg.text,
                akeyMsg.retry
                  ? h("button", { type: "button", className: "dru-linkbtn", style: { marginLeft: 8 }, disabled: akeyBusy, onClick: akeyMsg.retry }, akeyBusy ? "重试中…" : "立即重试")
                  : null)
            : null,
          // 【0.7.10】二维码/链接只在**设备确实连上**（或旧 host 无法判断 phase）时出现：
          // 生产里 100 人反复取 key 而 bridge 从未注册 —— 那时候面板画出来的码扫了也进不去。
          // 没连上时给「等它自动连上」的说明，而不是一个能点却没用的「生成访问链接」。
          showKey ? h("div", null, [
            appMode ? h("div", { className: "dru-key-note", style: { marginTop: 8 } }, "手机 APP 免密配对")
            : h("div", { className: "dru-url big", style: { marginTop: 8 } },
              h("span", null, akey.url),
              h("button", { type: "button", onClick: copyKeyUrl }, copiedKey ? "已复制" : "复制")
            ),
            h("div", { className: "dru-access-flex" },
              h("div", { className: "dru-access-col", style: { alignItems: "center" } },
                appMode ? (appQr
                  ? h("img", { className: "dru-qr-img", style: { width: 228, height: 228 }, src: appQr, alt: "手机 APP 免密配对码" })
                  : h("div", { className: "dru-qr-ph" }, appPair.busy ? "正在生成配对码…" : appPair.error || "配对码已过期，请重新生成"))
                : akey.qr_data_url
                  ? h("img", { className: "dru-qr-img", src: akey.qr_data_url, alt: "远程访问二维码" })
                  : h("div", { className: "dru-qr-ph" }, "二维码生成中 / 暂不可用\n链接仍可复制或直接打开"),
                appMode ? (appQr ? h("div", { className: "dru-cd dru-cd-ok" },
                  "免密配对剩余 " + fmtRemain(appPair.expires - nowTick)) : null)
                : h("div", { className: "dru-cd" + (remainMs > 0 ? " dru-cd-ok" : "") },
                  "有效至 " + fmtClock(akey.expires_at) + " · 剩余 " + fmtRemain(remainMs)),
                h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: appMode ? function () { setAppPair(null); } : loadAppPair },
                  appMode ? "切换网页二维码" : "手机 APP 免密配对")
              ),
              h("div", { className: "dru-access-col" },
                h("div", { className: "dru-key-note" },
                  appMode ? "用 DSH Remote APP 扫码登录并解锁。仅限本人使用，切勿截图或转发。"
                  : akey.ttl_ms === 1800000 ? "扫码即进入，30 分钟有效、用一次即失效。" : "扫码即进入，用一次即失效。"),
                appMode ? h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: !!appPair.busy, onClick: loadAppPair },
                  "重新生成配对码")
                : h("div", { className: "dru-actions", style: { marginTop: 2 } },
                  h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: akeyBusy, onClick: openKeyUrl }, "直接打开"),
                  h("button", { type: "button", className: "dru-btn dru-btn-ghost", disabled: akeyBusy, onClick: loadAccessKey }, akeyBusy ? "生成中…" : "刷新二维码/访问链接")
                ),
                // 【0.6.18】原来这里只有一行 hint，右列下方空着一大片 —— 现在改成**提醒区**：
                // 未读公告入口 / 重启提醒 / 使用提示集中在此（引导用户"下一步做什么"，而不是散落各处）。
                renderAccessTips(showKey)
              )
            )
          ]) : !loggedInSaaS ? h("div", null, [
            h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "登录下方「🔑 账号」卡片中的手机号账号后，即可生成一次性访问链接，让手机或另一台电脑远程使用同一份 dsh web。"),
            h("div", { className: "dru-actions", style: { marginTop: 8 } },
              h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: akeyBusy, onClick: loadAccessKey },
                akeyBusy ? "生成中…" : "生成访问链接")
            )
          ]) : !canScan ? h("div", null, [
            // 已登录、但设备还没连上（或刚掉线）：这一档**不给**「生成访问链接」。
            // 签发一把进不去的密钥只会让用户多试几次、多签几把（见 canShowAccessKey 的生产证据）。
            h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "设备还没连上（" + (connText || "正在自动连接…") + "）：连上后二维码/访问链接会自动出现在这里，"
              + "不需要刷新页面，也不需要重复点任何按钮。"),
            h("div", { className: "dru-actions", style: { marginTop: 8 } },
              h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: busy !== "", onClick: retryConnect }, busy === "connect-retry" ? "检测中…" : "立即检测连接"),
              h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: copyDiagnostics }, copiedDiag ? "已复制" : "复制诊断信息"))
          ]) : h("div", null, [
            h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "正在生成一次性访问链接…（手机或另一台电脑扫码/打开即可进入）"),
            h("div", { className: "dru-actions", style: { marginTop: 8 } },
              h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: akeyBusy, onClick: loadAccessKey },
                akeyBusy ? "生成中…" : "生成访问链接")
            )
          ])
        ]);
      }

      // ---------- 📲 已授权设备卡（展开列表 + 行内 取消配对/删除记录 + 底部 清理已解绑） ----------
      function deviceLabel(s) {
        if (s && s.label) return String(s.label);
        var parts = [];
        if (s && s.os) parts.push(String(s.os));
        if (s && s.browser) parts.push(String(s.browser));
        return parts.length ? parts.join(" ") : "未知设备";
      }
      function deviceMeta(s) {
        var parts = [];
        if (s && s.os) parts.push(String(s.os));
        if (s && s.browser) parts.push(String(s.browser));
        return parts.join(" · ");
      }
      function renderDeviceList() {
        if (devSessions === null) {
          return h("div", { className: "dru-hint" }, devBusy === "list" ? "正在加载已授权设备…" : "加载已授权设备中，请稍候或点上方按钮重试");
        }
        if (devSessions.length === 0) {
          return h("div", { className: "dru-fb-empty" }, "暂无已授权设备（手机扫码后出现）");
        }
        var revokedCount = devSessions.filter(function (s) { return !!(s && s.revoked_at); }).length;
        return h("div", null, [
          devSessions.map(function (s) {
            var id = s && s.id;
            var revoked = !!(s && s.revoked_at);
            return h("div", { key: id, className: "dru-dev" },
              h("div", { className: "dru-dev-top" },
                h("span", { className: "dru-dev-name" }, deviceLabel(s)),
                deviceMeta(s) ? h("span", { className: "dru-dev-meta" }, deviceMeta(s)) : null,
                revoked ? h("span", { className: "dru-dev-tag dru-dev-tag-off" }, "已取消配对") : null
              ),
              h("div", { className: "dru-dev-sub" },
                "首次配对 " + fmtDT(s && s.created_at) +
                (s && s.last_seen_at ? " · 最近活跃 " + fmtDT(s.last_seen_at) : "") +
                (revoked ? " · 取消于 " + fmtDT(s.revoked_at) : "")
              ),
              h("div", { className: "dru-actions", style: { marginTop: 8 } },
                revoked ? null : h("button", {
                  type: "button",
                  className: "dru-btn dru-btn-danger",
                  disabled: devBusy !== "",
                  onClick: function () { doRevokeDevice(id); }
                }, devBusy === "revoke:" + id ? "取消中…" : armedDev === id ? "⚠ 再点一次确认取消配对" : "取消配对"),
                h("button", {
                  type: "button",
                  className: "dru-btn dru-btn-ghost",
                  style: { color: "var(--dru-danger)", borderColor: "var(--dru-danger)" },
                  disabled: devBusy !== "",
                  onClick: function () { doDeleteDevice(id); }
                }, devBusy === "delete:" + id ? "删除中…" : armedDel === id ? "⚠ 再点一次确认删除记录" : "删除记录")
              )
            );
          }),
          h("div", { className: "dru-hint", style: { marginTop: 4 } },
            "取消配对后，对方需重新扫码/登录才能再次远程访问本机。"),
          h("div", { className: "dru-actions", style: { marginTop: 8, borderTop: "1px dashed var(--dru-border-soft)", paddingTop: 8 } },
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-ghost",
              disabled: devBusy !== "" || revokedCount === 0,
              onClick: doPurgeDevices,
              title: revokedCount > 0 ? ("清理 " + revokedCount + " 条已解绑记录") : "没有已解绑记录"
            }, devBusy === "purge" ? "清理中…" : purgeArmed ? "⚠ 再点一次确认清理已解绑" : "清理已解绑" + (revokedCount > 0 ? "（" + revokedCount + "）" : ""))
          )
        ]);
      }
      function renderDevicesCard() {
        var count = devSessions === null ? null : devSessions.length;
        var btnLabel = devOpen
          ? "收起已授权设备列表"
          : "已授权设备 " + (count === null ? "…" : count) + "（点击展开管理）";
        return card("📲 已授权设备", [
          h("div", { className: "dru-actions", style: { marginTop: 2 } },
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-ghost",
              style: { width: "100%" },
              disabled: devBusy !== "",
              onClick: toggleDevices
            }, devBusy === "list" ? "加载中…" : btnLabel)
          ),
          devOpen ? renderDeviceList() : null,
          devMsg
            ? h("div", { className: "dru-msg dru-msg-" + devMsg.kind, style: { marginTop: 6 } },
                devMsg.text,
                devMsg.retry
                  ? h("button", { type: "button", className: "dru-linkbtn", style: { marginLeft: 8 }, disabled: devBusy !== "", onClick: devMsg.retry }, devBusy === "list" ? "重试中…" : "立即重试")
                  : null)
            : null
        ]);
      }

      // ═════════════════════════════════════════════════════════════════════
      // 🧭 主面板 IA（2026-11-07 业主 UX 重做）
      //
      // 旧结构（被业主否掉）：「顶部 3 个 tab（云端/自建/微信）」+ 一屏垂直堆叠的卡片 + 大段说明文字，
      //   且微信通道**登录后才出现** —— 用户原话：「顶部 3 个 tab 页，还要登录之后才有微信通道」
      //   「卡片式平铺堆叠，很糟糕」「全是文字堆砌，太密集，垂直往下垒」。
      // 新结构（本段实现）：
      //   · 一行状态头（连接状态 pill + 「打开手机端」主按钮）；
      //   · 2 列入口网格（≤3 行/卡）：手机访问 / 通知与消息通道 / 已授权设备 / 账号；
      //   · 一行文字入口（反馈 / 邀请 / 交流群 / 更多设置），高级设置默认折叠；
      //   · 所有"进入细节"的操作一律走弹层（IADialog：Esc、焦点陷阱、关闭回焦点）；
      //   · 原来的「云端/自建」降级成**手机访问弹层里的分段控件**，不再占据顶部导航；
      //   · 登录**不再隐藏任何功能**：未登录时网格与卡片照常显示，卡片文案写「登录后可同步」，
      //     点开进账号弹层登录，成功后在原地刷新（状态更新即重渲染，无需刷新页面）。
      // ═════════════════════════════════════════════════════════════════════

      /** 弹层开关：同一时刻只开一个（真实产品里多弹层叠加只会让用户更迷路）。 */
      function openIAModal(name, why) {
        setMessage(null);
        setIaLoginWhy(why ? String(why) : "");
        setIaModal(name);
        if (name === "channel") {
          setIaChStep("list");
          setImBotsMsg(null);
          setImBotsFieldErr({});
          loadImBots().then(function (b) {
            var w = (b && b.wecom) || {};
            setImBotsBotId(String(w.botId || ""));
            setImBotsSecret("");
            setImBotsChat(String(w.targetChatId || ""));
            setImBotsSessionId(String(w.sessionId || ""));
            setImBotsSessionTitle(String(w.sessionTitle || ""));
            setImBotsWhyOpen(false);
            setImBotsUrl(String(w.url || ""));
            var d = (b && b.dingtalk) || {};
            setImDingId(String(d.clientId || ""));
            setImDingSecret("");
            setImDingRobot(String(d.robotCode || ""));
            var f = (b && b.feishu) || {};
            setImFeishuAppId(String(f.appId || ""));
            setImFeishuSecret("");
            setImFeishuRecv(String(f.receiveId || ""));
            setImFeishuType(String(f.receiveIdType || "open_id"));
            setImFeishuWizard(false);
            setImPlatMsg(null);
            setImPlatErr({});
            var deps = b && b.status && b.status.deps && b.status.deps.feishu;
            if (deps) setImDeps(deps);
            loadImDeps();
            // 授权会话在桥里持久化：重开面板时若仍在等待，恢复展示（URL/剩余时间从状态文件读）
            api("/dsh-remote/im-dingtalk-auth/status").then(function (a) {
              if (a && a.state === "waiting") {
                setImDingAuth({
                  phase: "waiting", url: String(a.url || ""), startedAt: Date.now(),
                  expiresAt: Number(a.expiresAt) || (Date.now() + 15 * 60 * 1000),
                  remainingSec: Number(a.remainingSec) || 0, error: ""
                });
              }
            }).catch(function () { /* 忽略 */ });
          });
        }
        // 数据加载交给下面的 effect（按"弹层是否打开"触发）：
        // 不在这里直接调 loadAccessKey/loadDevices —— 点击处理里同步改 busy 态会让弹层第一帧
        // 停在「生成中…」而不是空态，读屏/用例与真实用户看到的都应该是"空态 + 一个按钮"。
      }

      // 打开弹层时按需拉数据（幂等；失败由既有重试/红字逻辑兜底）。
      // 注：这里**不再**额外拉 access-key / 设备列表 —— 面板已有「已登录 home 停留即取码」的
      // 既有 effect（含 25s 轮换），弹层打开时那份数据本就已经在页面上。重复拉会让"一次登录"
      // 打两次 /access-key（生产里浪费签发额度，也和既有回归用例的期望冲突）。
      function closeIAModal() { setIaModal(null); }

      /** A4/A5：未登录时不要静默失败 —— 直接弹登录弹层，并说明"登录后才能用手机访问"；
       *  登录成功后自动回到「手机访问」流程继续生成访问码（iaAfterLogin）。 */
      function openMobileAccess() {
        if (!loggedIn) {
          setIaAfterLogin("mobile");
          openIAModal("account", "登录后才能用手机访问");
          return;
        }
        openIAModal("mobile");
      }

      // 登录成功回跳：把"刚才想做的事"接上（目前只有手机访问这一个意图）。
      useEffect(function () {
        if (!loggedIn || iaAfterLogin !== "mobile") return;
        setIaAfterLogin("");
        try { openIAModal("mobile"); } catch (e) { /* 忽略 */ }
      }, [loggedIn, iaAfterLogin]);

      /** 连接状态 → pill 语义（圆点 + 文案；不只靠颜色）。 */
      function iaConnState() {
        if (st === null) return { cls: "", text: "连接中…" };
        if (connInfo && connInfo.locked) return { cls: "is-warn", text: "本机已锁定" };
        if (!loggedIn) return { cls: "is-warn", text: "未登录" };
        if (connOnline) return { cls: "is-on", text: "已连接" };
        if (connPhase === "error") return { cls: "is-warn", text: "连接异常" };
        if (connPhase && connPhase !== "online") return { cls: "", text: "连接中…" };
        return { cls: "", text: serviceRunning ? "等待设备连接" : "未连接" };
      }

      /** 入口卡（每卡 ≤3 行：标题 / 一行状态 / 操作）。 */
      function iaCard(icon, title, meta, actions) {
        return h("div", { className: "dru-ia-card" },
          h("div", { className: "dru-ia-card-top" },
            h("span", { className: "dru-ia-ico" }, druIcon(icon)),
            h("div", { className: "dru-ia-card-title" }, title)),
          h("div", { className: "dru-ia-card-meta" }, meta),
          h("div", { className: "dru-ia-card-actions" }, actions)
        );
      }

      function renderIAHeader() {
        var cs = iaConnState();
        return h("div", { className: "dru-ia-head" },
          h("div", { className: "dru-ia-pill " + cs.cls, role: "status", "aria-live": "polite" },
            h("span", { className: "dru-ia-pill-dot", "aria-hidden": "true" }),
            cs.text),
          h("div", { className: "dru-ia-head-actions" },
            // A3：登录/退出登录**同一位置**（状态头右侧；账号弹层里不再放退出按钮）。
            // 未登录显示「登录 / 注册」入口，点击弹账号弹层。
            loggedIn
              ? h("button", {
                  type: "button", className: "dru-ia-btn", disabled: busy !== "",
                  title: "退出登录（电脑端后台服务与手机端连接不受影响）",
                  onClick: function () { doLogout(false); }
                }, "退出登录")
              : h("button", {
                  type: "button", className: "dru-ia-btn",
                  onClick: function () { openIAModal("account"); }
                }, "登录 / 注册"),
            h("button", { type: "button", className: "dru-ia-btn is-primary", onClick: openMobileAccess },
              druIcon("phone"), "打开手机端")
          )
        );
      }

      /** 入口网格：4 张卡（2×2），每卡只讲一件事。 */
      function renderIAGrid() {
        var w = (imBots && imBots.wecom) || {};
        var ws = (imBots && imBots.status) || {};
        var chMeta;
        if (imBots === null) chMeta = "企业微信机器人 · 读取中…";
        else if (ws.connected) chMeta = "企业微信机器人 · 已连接";
        else if (w.enabled || w.hasSecret) chMeta = "企业微信机器人 · 已配置（未连接）";
        else chMeta = "企业微信机器人 · 未配置";

        var devCount = devSessions === null ? null : devSessions.length;
        var devMeta = !loggedIn
          ? "登录后可同步设备"
          : (devCount === null ? "尚未加载" : (devCount + " 台已授权设备"));

        var acctMeta = st === null ? "读取中…" : (loggedIn ? (st.config && st.config.phone ? st.config.phone : "已登录") : "未登录（登录后可同步）");

        var remain = 0;
        if (akey) { var expMs = toMs(akey.expires_at); if (expMs) remain = expMs - nowTick; }
        var mobileMeta = !loggedIn
          ? "登录后即可生成一次性访问码"
          : (akey && akey.url && remain > 0 ? ("访问码有效 · " + fmtRemain(remain) + "后过期") : "尚未生成访问码");

        return h("div", { className: "dru-ia-grid" },
          iaCard("phone", "手机访问", mobileMeta,
            h("button", { type: "button", className: "dru-ia-btn is-primary", onClick: openMobileAccess },
              loggedIn ? (akey && akey.url ? "查看访问码" : "生成访问码") : "登录并生成访问码")),
          iaCard("bell", "通知与消息通道", chMeta,
            h("button", { type: "button", className: "dru-ia-btn", onClick: function () { openIAModal("channel"); } }, "设置")),
          iaCard("devices", "已授权设备", devMeta,
            h("button", { type: "button", className: "dru-ia-btn", onClick: function () { openIAModal("devices"); } }, "管理")),
          iaCard("user", "账号", acctMeta,
            h("button", { type: "button", className: "dru-ia-btn", onClick: function () { openIAModal("account"); } },
              loggedIn ? "我的信息" : "登录 / 注册"))
        );
      }

      /** 一行文字入口：低频功能收在这里，主界面保持清爽。 */
      function renderIALinks() {
        var unread = annState.ok && annState.bubble && typeof annState.unread === "number" ? annState.unread : 0;
        return h("div", { className: "dru-ia-links" },
          h("button", { type: "button", className: "dru-ia-link", onClick: function () { setView("feedback"); } }, druIcon("chat"), "用户反馈"),
          h("button", { type: "button", className: "dru-ia-link", onClick: function () { setView("invite"); loadInvite(); } }, "邀请有礼"),
          community && community.qrcode
            ? h("button", { type: "button", className: "dru-ia-link", onClick: function () { setCommOpen(true); } }, "加入交流群")
            : null,
          h("button", {
            type: "button", className: "dru-ia-link", "aria-expanded": moreOpen ? "true" : "false",
            onClick: function () { setMoreOpen(!moreOpen); }
          }, moreOpen ? "收起高级设置" : "更多设置", druIcon(moreOpen ? "left" : "right")),
          unread > 0 ? h("span", { className: "dru-hint", style: { marginLeft: "auto" } }, "有 " + unread + " 条未读公告") : null
        );
      }

      /** 后台服务卡（从旧 renderHome 搬出来；文案压缩，不再解释内部实现细节）。 */
      function renderBridgeCard() {
        var autostartText = st ? (st.service && (st.service.plistExists || st.service.serviceManager === "detached")
          ? (st.service.serviceManager === "detached"
            ? (st.service.autostartTask
              ? "自启动：已注册登录任务（Windows 任务计划程序 dsh-remote-bridge）"
              : "自启动：未注册（由面板在 dsh web 启动时自动拉起）")
            : "自启动服务已安装")
          : "自启动服务未安装（启动时自动创建）") : "";
        var deviceText = st && st.config && st.config.deviceId ? ("设备 ID：" + st.config.deviceId) : "设备 ID：生成中";
        return h("div", { className: "dru-card" },
          h("h3", null, "后台服务"),
          // A6：业主点名要这句提示 —— 显眼但不刺眼（浅色提示条 + 图标，不占满屏、不闪）
          h("div", { className: "dru-bridge-keep", role: "note" },
            druIcon("alert", 14),
            h("span", null, "保持在线，才能用手机端远程控制这台电脑，请不要关闭。")),
          // A6：横向紧凑布局（2 列网格）：状态 / 启停按钮 / 自启动 / 设备 ID 不再一列排队
          h("div", { className: "dru-bridge-grid" },
            h("div", { className: "dru-bridge-cell" },
              h("div", { className: "dru-status-line" },
                h("span", { className: "dru-dot " + (serviceRunning ? "dru-dot-on" : "dru-dot-off") }),
                h("span", null, st ? serviceStateText : "查询中…"),
                launchdPid ? h("span", { className: "dru-meta", style: { marginTop: 0 } }, "(pid=" + launchdPid + ")") : null)),
            h("div", { className: "dru-bridge-cell dru-bridge-cell-action" },
              !serviceRunning
                ? h("button", { type: "button", className: "dru-btn dru-btn-primary", disabled: busy !== "", onClick: function () { toggleBridge(true); } }, busy === "start" ? "启动中…" : "启动后台服务")
                : h("button", { type: "button", className: "dru-btn dru-btn-danger", disabled: busy !== "", onClick: function () { toggleBridge(false); } }, busy === "stop" ? "停止中…" : "停止后台服务")),
            h("div", { className: "dru-bridge-cell dru-meta" }, autostartText),
            h("div", { className: "dru-bridge-cell dru-meta" }, deviceText)
          ),
          connInfo && connInfo.runtimeRestartPending
            ? h("div", { className: "dru-msg dru-msg-warn", role: "status" },
                "后台服务已更新。当前连接会继续运行，任务结束后请停止再启动后台服务，新线路和附件查看功能即可生效。")
            : null,
          connInfo && connPhase && connPhase !== "no_account"
            ? h("div", { className: "dru-hint", style: { marginTop: 8 } },
                "连接进度：" + (connInfo.locked ? "本机已被锁定（额度已满，升级或解绑后自动恢复）" : connText))
            : null,
          st && !serviceRuntimeReady
            ? h("div", { className: "dru-hint", style: { marginTop: 8 } }, "运行环境正在自动补装，装完会自动启动，不需要你操作。")
            : serviceCrashing
              ? h("div", { className: "dru-hint", style: { marginTop: 8 } }, "上次启动失败，已自动修复并重试；若持续失败请到「版本与更新」点一键更新。")
              : null,
          st && st.service && st.service.bindError
            ? (function (be) {
                var isLocked = be.code === "device_locked" || be.code === "device_limit_exceeded";
                var beLimit = (be.limit === 0 || be.limit) ? be.limit : null;
                var isBindCap = be.code === "device_bind_cap";
                return h("div", { className: "dru-msg dru-msg-err", style: { marginTop: 8 } },
                  (isLocked ? "本机已被锁定：" : "设备注册失败：") + (be.message || "未说明原因"),
                  h("div", { className: "dru-hint", style: { marginTop: 4 } },
                    isLocked
                      ? lockedPanelDetail(beLimit)
                      : isBindCap
                        ? "已绑定设备数达到上限（device_bind_cap）：请在手机端「管理电脑」解绑不再使用的设备；解绑后本机会自动恢复（后台守护按指数退避重试，无需反复点按钮）。"
                        : "请确认网络与账号状态后重试；仍未解决可点「彻底卸载」后重新安装。"));
              })(st.service.bindError)
            : null
        );
      }

      /** 「更多设置」：后台服务 / 版本与更新 / 关于。低频但必须有出口，默认折叠。 */
      function renderMoreSettings() {
        return h("div", { className: "dru-ia" },
          renderBridgeCard(),
          h(SelfManageCard, null),
          h("div", { className: "dru-card" },
            h("h3", null, "关于 dsh-remote-web"),
            h("div", { className: "dru-hint" }, "用手机或另一台电脑随时接管这台电脑上的 DeepSeek Harness：装上即得专属加密地址，免公网 IP、免内网穿透，全程加密。"),
            h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "匿名装机统计：只上报「装机 / 连接是否成功」这类事件（安装开始与失败原因、后台服务是否注册成功、是否首次远程打通）——"
              + "不含任何账号、手机号、会话或文件内容、主机名、路径、设备指纹与 IP；标识是本机随机 ID（重装即变）。"
              + "用环境变量 DSH_REMOTE_TELEMETRY=0 可完全关闭（不生成 ID、不发任何请求）。"),
            h("div", { className: "dru-hint", style: { marginTop: 6 } },
              "端到端加密：手机与电脑之间的消息内容用账号密码派生的密钥加密，密钥与密码不落服务端（中继只可见路径 / 大小 / 时间）。")
          )
        );
      }

      // ── 弹层内容 ──────────────────────────────────────────────────────────
      /** 自建服务表单（从旧 home 的自建卡搬出来，放进「手机访问」弹层的分段里）。 */
      function renderSelfHostBody() {
        if (st && st.config && st.config.mode === "local") {
          return h("div", null,
            h("div", { className: "dru-ia-state is-ok" }, druIcon("check"), "已连接 " + (st.config.selfHostUrl || "自建服务")),
            h("div", { className: "dru-hint", style: { marginTop: 8 } }, "当前使用自建服务（本地认证，无需手机号账号）。切回云端：切到「云端服务」分段用手机号登录即可。")
          );
        }
        return h("div", null,
          field("服务器地址", input({ value: selfHost, placeholder: "my.example.com:13443", onChange: function (e) { setSelfHost(e.target.value); } })),
          field("访问密钥", input({ type: "password", value: localKey, placeholder: "自建服务的访问密钥", autoComplete: "off", onChange: function (e) { setLocalKey(e.target.value); } })),
          h("button", { type: "button", className: "dru-btn dru-btn-primary", style: { width: "100%", marginTop: 8 }, disabled: busy !== "", onClick: saveLocal }, busy === "local" ? "保存中…" : "切换到自建服务"),
          h("div", { className: "dru-hint", style: { marginTop: 8 } }, "服务器地址由你的自建部署决定（不是上面的云端地址），填地址与访问密钥即可。")
        );
      }

      /** 账号弹层内容：已登录 → 复用既有 renderAccount()；未登录 → 登录/注册表单（原样搬过来）。 */
      function renderAccountBody() {
        if (st === null) return h("div", { className: "dru-hint" }, "正在读取远控状态…");
        if (loggedIn && st.config && st.config.phone) return renderAccount();
        return h("div", null,
          h("div", { className: "dru-ia-seg", role: "tablist", "aria-label": "登录或注册" },
            h("button", {
              type: "button", role: "tab", "aria-selected": authTab === "login" ? "true" : "false",
              className: "dru-ia-seg-btn" + (authTab === "login" ? " is-active" : ""),
              onClick: function () { setAuthTab("login"); setPwdOpen(false); setMessage(null); }
            }, "登录"),
            h("button", {
              type: "button", role: "tab", "aria-selected": authTab === "register" ? "true" : "false",
              className: "dru-ia-seg-btn" + (authTab === "register" ? " is-active" : ""),
              onClick: function () { setAuthTab("register"); setPwdOpen(false); setMessage(null); }
            }, "注册")
          ),
          authTab === "login"
            ? (pwdOpen
                ? renderResetPwdForm(true)
                : h("div", null,
                    field("手机号", input({ type: "tel", value: phone, placeholder: "11 位手机号", autoComplete: "tel", onChange: function (e) { setPhone(e.target.value); } })),
                    field("密码", input({ type: "password", value: pass, placeholder: "密码", autoComplete: "current-password", onChange: function (e) { setPass(e.target.value); } })),
                    field("验证码", h("div", { className: "dru-captcha" },
                      input({ value: lcapTxt, placeholder: "图中数字", autoComplete: "off", inputMode: "numeric", maxLength: 6, onChange: function (e) { setLcapTxt(e.target.value); } }),
                      h("div", { className: "dru-captcha-box", title: "看不清？点击刷新", onClick: function () { loadCaptcha("login"); }, dangerouslySetInnerHTML: lcap && lcap.svg && lcap.svg.indexOf("<svg") === 0 ? { __html: lcap.svg } : void 0 },
                        lcap && lcap.svg && lcap.svg.indexOf("<svg") !== 0 ? lcap.svg : null)
                    )),
                    h("button", { type: "button", className: "dru-btn dru-btn-primary", style: { width: "100%" }, disabled: busy !== "", onClick: doLogin }, busy === "login" ? "登录中…" : "登录"),
                    h("div", { style: { display: "flex", justifyContent: "flex-end", marginTop: 8 } },
                      h("button", { type: "button", className: "dru-linkbtn", disabled: busy !== "", onClick: togglePwdForm }, "忘记密码？"))
                  ))
            : h("div", null,
                field("手机号", input({ type: "tel", value: rphone, placeholder: "11 位手机号", autoComplete: "tel", onChange: function (e) { setRphone(e.target.value); } })),
                field("密码", input({ type: "password", value: rpass, placeholder: "至少 8 位", autoComplete: "new-password", onChange: function (e) { setRpass(e.target.value); } })),
                field("确认密码", input({ type: "password", value: rpass2, placeholder: "再次输入密码", autoComplete: "new-password", onChange: function (e) { setRpass2(e.target.value); } })),
                field("邀请码（选填）", input({ value: rInvite, placeholder: "邀请你的人的邀请码，如 A8K2M4XQ", autoComplete: "off", onChange: function (e) { setRInvite(e.target.value); } })),
                rcap && field("图形验证码", h("div", { className: "dru-captcha" },
                  input({ value: rcapTxt, placeholder: "图中数字", autoComplete: "off", inputMode: "numeric", maxLength: 6, onChange: function (e) { setRcapTxt(e.target.value); } }),
                  h("div", { className: "dru-captcha-box", title: "看不清？点击刷新", onClick: function () { loadCaptcha("register"); }, dangerouslySetInnerHTML: rcap.svg && rcap.svg.indexOf("<svg") === 0 ? { __html: rcap.svg } : void 0 },
                    rcap.svg && rcap.svg.indexOf("<svg") !== 0 ? rcap.svg : null)
                )),
                field("短信验证码", h("div", { className: "dru-captcha" },
                  input({ value: rsms, placeholder: "6 位验证码", autoComplete: "off", inputMode: "numeric", maxLength: 6, onChange: function (e) { setRsms(e.target.value); } }),
                  h("button", { type: "button", className: "dru-btn dru-btn-ghost", style: { flex: "none", padding: "0 14px" }, disabled: busy !== "", onClick: sendRegSms }, rsmsBtn)
                )),
                h("button", { type: "button", className: "dru-btn dru-btn-primary", style: { width: "100%" }, disabled: busy !== "", onClick: doRegister }, busy === "register" ? "注册中…" : "注册")
              ),
          message && h("div", { className: "dru-msg dru-msg-" + message.kind }, message.text)
        );
      }

      /** 手机访问弹层：二维码/链接/倒计时（复用既有 renderAccessCard）+ 云端/自建分段。 */
      function renderMobileModal() {
        if (iaModal !== "mobile") return null;
        var isLocal = mode === "local";
        return iaDialog(Object.assign({}, {
          title: "手机访问",
          sub: "手机扫码或在浏览器里打开链接，即可远程使用这台电脑上的 DSH",
          onClose: closeIAModal,
          foot: h("button", { type: "button", className: "dru-ia-btn", onClick: closeIAModal }, "完成")
        }, { children: [h("div", { className: "dru-ia-seg", role: "tablist", "aria-label": "接入方式" },
            h("button", {
              type: "button", role: "tab", "aria-selected": !isLocal ? "true" : "false",
              className: "dru-ia-seg-btn" + (!isLocal ? " is-active" : ""),
              onClick: function () { setMode("saas"); setMessage(null); }
            }, "云端服务"),
            h("button", {
              type: "button", role: "tab", "aria-selected": isLocal ? "true" : "false",
              className: "dru-ia-seg-btn" + (isLocal ? " is-active" : ""),
              onClick: function () { setMode("local"); setMessage(null); }
            }, "自建服务")
          ),
          isLocal ? renderSelfHostBody() : renderAccessCard(),
          // 已授权设备概览（与入口网格里的设备卡同源）：扫码/发链接之后「哪台手机已授权」是同一件事的下半段。
          (!isLocal && loggedIn)
            ? h("div", null,
                h("div", { className: "dru-ia-card-actions", style: { marginTop: 4 } },
                  h("button", {
                    type: "button", className: "dru-ia-btn",
                    onClick: function () { setIaModal("devices"); }
                  }, "已授权设备 " + (devSessions === null ? "…" : devSessions.length) + "（管理）")),
                devMsg ? h("div", { className: "dru-msg dru-msg-" + devMsg.kind, style: { marginTop: 8 } }, devMsg.text) : null)
            : null] }));
      }

      /** 通道列表行（弹层第一步）。 */
      function iaChannelRow(icon, title, sub, go, goText) {
        return h("button", { type: "button", className: "dru-ia-row", onClick: go },
          h("span", { className: "dru-ia-ico" }, druIcon(icon)),
          h("span", { className: "dru-ia-row-main" },
            h("span", { className: "dru-ia-row-title" }, title),
            h("span", { className: "dru-ia-row-sub" }, sub)),
          h("span", { className: "dru-ia-row-go" }, goText, druIcon("right"))
        );
      }

      /** 企微通道档位条（2026-11-07 桥侧会员判定）：取不到 tier 就**不渲染**，绝不猜。 */
      function iaTierBar(ws) {
        try {
          var tier = String((ws && ws.tier) || "");
          if (tier !== "free" && tier !== "pro" && tier !== "pro_max") return null;
          if (tier === "free") {
            var remaining = (typeof ws.remainingMessages === "number" && isFinite(ws.remainingMessages))
              ? ws.remainingMessages : null;
            var perMonth = Number(ws.messagesPerMonth) > 0 ? Number(ws.messagesPerMonth) : 0;
            var used = ws.usage && typeof ws.usage.messages === "number" ? ws.usage.messages : null;
            // 只有「桥明确给了余量」或「每月上限+本月已用」才显示数字；否则不瞎猜。
            if (remaining === null && perMonth && used !== null) remaining = Math.max(0, perMonth - used);
            var txt = "免费档";
            if (remaining !== null) txt += " · 本月剩余 " + remaining + " 条指令";
            if (perMonth) txt += "（每月 " + perMonth + " 条）";
            return h("div", { className: "dru-ia-tier", role: "status" },
              h("span", { className: "dru-ia-tier-name" }, txt),
              h("a", {
                className: "dru-ia-tier-link", href: "/app/promo", target: "_blank", rel: "noopener"
              }, "升级 Pro 不限量"));
          }
          return h("div", { className: "dru-ia-tier is-member", role: "status" },
            h("span", { className: "dru-ia-tier-name" }, "会员档 · 指令不限"));
        } catch (e) { return null; }
      }

      /** 统一的表单字段结构（label + 控件 + 错误位；错误就近显示）。 */
      function iaField(label, htmlFor, control, errText, hintText, extraHintId) {
        // 同时带 dru-field 语义类名（任务里约定的字段结构名），样式仍由 .dru-ia-field 承担。
        return h("div", { className: "dru-ia-field dru-field" },
          h("label", { className: "dru-ia-label", htmlFor: htmlFor }, label),
          control,
          errText ? h("div", { id: extraHintId || undefined, className: "dru-ia-err", role: "alert" }, errText) : null,
          hintText ? h("div", { className: "dru-ia-hint" }, hintText) : null
        );
      }
      /** 会话 id 的短形态（下拉里标题可能重复，短 id 帮用户区分）。 */
      function iaShortId(id) {
        var s2 = String(id || "");
        return s2.length > 8 ? (s2.slice(0, 8) + "…") : s2;
      }
      /** 会话标题截断（业主：下拉文案别撑爆一行）。 */
      function iaTruncTitle(t) {
        var s2 = String(t || "").trim();
        if (!s2) return "未命名会话";
        return s2.length > 24 ? (s2.slice(0, 24) + "…") : s2;
      }
      /** 时间戳 → 本地 HH:MM（拿不到就空串，绝不显示 Invalid Date）。 */
      function iaHHMM(ms) {
        var n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "";
        try {
          var d = new Date(n);
          var p = function (v) { return String(v).padStart(2, "0"); };
          return p(d.getHours()) + ":" + p(d.getMinutes());
        } catch (e) { return ""; }
      }
      /** 当前实际转发目标的一句话（绑定会话：<title or 跟随活跃>）。 */
      function iaBoundSessionText() {
        var ws = (imBots && imBots.status) || {};
        var list = Array.isArray(ws.sessions) ? ws.sessions : [];
        var bound = String(ws.boundSessionId || "");
        if (bound) {
          var hit = null;
          for (var i = 0; i < list.length; i++) { if (list[i] && list[i].id === bound) { hit = list[i]; break; } }
          return iaTruncTitle((hit && hit.title) || bound);
        }
        var activeTitle = String(ws.activeSessionTitle || "");
        return activeTitle ? ("跟随活跃（" + iaTruncTitle(activeTitle) + "）") : "跟随活跃会话";
      }

      /** 企业微信配置步骤：会话绑定 / Bot ID / Secret（不回显）/ 接收会话 ID / 保存并连接 / 测试。 */
      function renderWecomStep(close) {
        var w = (imBots && imBots.wecom) || {};
        var ws = (imBots && imBots.status) || {};
        var fieldErr = imBotsFieldErr || {};
        var sessions = Array.isArray(ws.sessions) ? ws.sessions : [];
        var stateLine = null;
        if (imBotsBusy === "test") {
          stateLine = h("div", { className: "dru-ia-state", role: "status", "aria-live": "polite" }, h("span", { className: "dru-spin" }), "正在连接企业微信…（最多 10 秒）");
        } else if (imBotsMsg) {
          stateLine = h("div", {
            className: "dru-ia-state " + (imBotsMsg.kind === "ok" ? "is-ok" : imBotsMsg.kind === "warn" ? "is-warn" : "is-err"),
            role: "status", "aria-live": "polite"
          }, imBotsMsg.text);
        } else if (ws.connected) {
          stateLine = h("div", { className: "dru-ia-state is-ok", role: "status" }, druIcon("check"), "已连接" + (ws.authenticated ? "（鉴权通过）" : ""));
        } else if (w.enabled || w.hasSecret) {
          stateLine = h("div", { className: "dru-ia-state", role: "status" }, "已保存，等待连接…" + (ws.lastError ? "：" + ws.lastError : ""));
        }

        // 会话下拉：默认「跟随当前活跃会话」+ 状态文件里的会话（只读桥写的数据，不自己拉会话列表）
        var sessionOptions = [h("option", { value: "" }, "跟随当前活跃会话（默认）")];
        for (var i = 0; i < sessions.length; i++) {
          var it = sessions[i] || {};
          if (!it.id) continue;
          sessionOptions.push(h("option", { value: String(it.id) },
            iaTruncTitle(it.title) + " · " + iaShortId(it.id)));
        }
        // 免费档：桥会忽略 sessionId（bindingGated=true）→ 下拉置灰 + 「会员功能」徽章 + 悬停说明。
        var sessionGated = !!ws.bindingGated;
        var sessionIgnored = sessionGated && !!String(imBotsSessionId || "").trim();
        var sessionSelect = h("select", {
          id: "dru-wecom-session", className: "dru-ia-input", value: sessionGated ? "" : String(imBotsSessionId || ""),
          disabled: sessionGated ? true : undefined,
          "aria-disabled": sessionGated ? "true" : undefined,
          title: sessionGated ? "升级后可固定转接会话" : undefined,
          "aria-invalid": fieldErr.session ? "true" : "false",
          "aria-describedby": fieldErr.session ? "dru-wecom-session-err" : undefined,
          onChange: function (e) {
            var sid = String(e.target.value || "");
            var title = "";
            for (var k = 0; k < sessions.length; k++) {
              if (sessions[k] && String(sessions[k].id) === sid) { title = String(sessions[k].title || ""); break; }
            }
            setImBotsSessionId(sid);
            setImBotsSessionTitle(sid ? title : "");
          }
        }, sessionOptions);

        return iaDialog(Object.assign({}, {
          title: "企业微信智能机器人",
          sub: "填 Bot ID 与 Secret 即可；Secret 只保存在本机，不会回显",
          onClose: close,
          foot: [
            h("button", {
              type: "button", className: "dru-ia-btn is-primary", disabled: imBotsBusy !== "",
              onClick: function () { saveImBots(true); }
            }, imBotsBusy === "test" ? "连接中…" : "保存并连接"),
            h("button", { type: "button", className: "dru-ia-btn", disabled: imBotsBusy !== "", onClick: function () { saveImBots(false); } },
              imBotsBusy === "save" ? "保存中…" : "仅保存"),
            h("button", { type: "button", className: "dru-ia-btn is-ghost", disabled: imBotsBusy !== "", onClick: function () { testImBots(); } }, "测试"),
            // 次要动作：发一张演示卡（按钮不会真的执行），不抢主操作。
            h("button", {
              type: "button", className: "dru-ia-btn is-ghost", disabled: imBotsBusy !== "",
              onClick: function () { sendPreviewCard(); }
            }, imBotsBusy === "preview" ? "发送中…" : "发送预览卡片")
          ]
        }, { children: [
          // 2026-11-07：档位条（免费档显示本月剩余指令 + 升级入口；会员档显示不限量；取不到不渲染）
          iaTierBar(ws),
          // 当前实际转发目标：一行说清楚（状态不只靠颜色/图标）
          h("div", { className: "dru-ia-state" }, druIcon("chat"), "绑定会话：" + iaBoundSessionText()),
          // 没有接收方时如实提示（不拦着点：桥会记日志跳过，用户自己能看到结果）
          (!ws.boundChatId && !String(imBotsChat || "").trim() && !String(w.targetChatId || "").trim())
            ? h("div", { className: "dru-ia-hint" }, "还没有接收方：先在企微里给机器人发一句话完成绑定（现在点也能发，桥会跳过）。")
            : null,
          iaHHMM(ws.lastPreviewCardAt)
            ? h("div", { className: "dru-ia-hint" }, "上次预览：" + iaHHMM(ws.lastPreviewCardAt))
            : null,
          iaField(
            sessionGated
              ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                  "转接到哪个会话",
                  h("span", { className: "dru-ia-badge", title: "升级后可固定转接会话" }, "会员功能"))
              : "转接到哪个会话",
            "dru-wecom-session", sessionSelect,
            fieldErr.session || "",
            sessionGated
              ? (sessionIgnored
                  ? "当前跟随活跃会话（免费档不能固定转接：升级后可固定转接会话）。"
                  : "免费档不能固定转接会话：当前跟随活跃会话，升级后可固定。")
              : (sessions.length
                  ? "给机器人发消息时，转发到这个会话；默认跟随当前活跃会话。"
                  : "还没有会话，去创建一个任务后这里会出现。"),
            "dru-wecom-session-err"),
          iaField("Bot ID", "dru-wecom-bot",
            h("input", {
              id: "dru-wecom-bot", className: "dru-ia-input", type: "text", value: imBotsBotId,
              placeholder: "aibxxxxxxxx", autoComplete: "off", spellCheck: false,
              "aria-invalid": fieldErr.botId ? "true" : "false",
              "aria-describedby": fieldErr.botId ? "dru-wecom-bot-err" : undefined,
              onChange: function (e) { setImBotsBotId(e.target.value); }
            }),
            fieldErr.botId || "", null, "dru-wecom-bot-err"),
          iaField("Secret", "dru-wecom-secret",
            h("div", { className: "dru-ia-input-row" },
              h("input", {
                id: "dru-wecom-secret", className: "dru-ia-input",
                type: imBotsShowSecret ? "text" : "password", value: imBotsSecret,
                placeholder: w.hasSecret ? "已保存（留空表示不修改）" : "粘贴机器人 Secret",
                autoComplete: "new-password", spellCheck: false,
                "aria-invalid": fieldErr.secret ? "true" : "false",
                "aria-describedby": fieldErr.secret ? "dru-wecom-secret-err" : undefined,
                onChange: function (e) { setImBotsSecret(e.target.value); }
              }),
              h("button", {
                type: "button", className: "dru-ia-iconbtn",
                "aria-label": imBotsShowSecret ? "隐藏 Secret" : "显示 Secret",
                onClick: function () { setImBotsShowSecret(!imBotsShowSecret); }
              }, druIcon(imBotsShowSecret ? "eyeoff" : "eye"))
            ),
            fieldErr.secret || "", "只保存在本机；已保存的 Secret 永远不回显。", "dru-wecom-secret-err"),
          iaField("接收会话 ID（可选）", "dru-wecom-chat",
            h("input", {
              id: "dru-wecom-chat", className: "dru-ia-input", type: "text", value: imBotsChat,
              placeholder: "留空即可", autoComplete: "off", spellCheck: false,
              "aria-invalid": fieldErr.chat ? "true" : "false",
              onChange: function (e) { setImBotsChat(e.target.value); }
            }),
            fieldErr.chat || "", "不知道填什么就留空——你在企业微信里给机器人发一句话后会自动绑定。"),
          // 高级项收进折叠：主表单只留 4 个字段（一屏一主操作）
          h("div", { className: "dru-ia-field" },
            h("button", {
              type: "button", className: "dru-ia-disclose", "aria-expanded": imBotsWhyOpen ? "true" : "false",
              onClick: function () { setImBotsWhyOpen(!imBotsWhyOpen); }
            }, "为什么要填这些", druIcon(imBotsWhyOpen ? "left" : "right")),
            imBotsWhyOpen
              ? h("div", { className: "dru-ia-hint", style: { padding: "8px 2px 0" } },
                  "Bot ID/Secret 来自企业微信「智能机器人」页，机器人靠它连接；接收会话 ID 与转接会话决定消息发到哪个对话；服务地址仅私有化部署才需要改。",
                  h("div", { style: { marginTop: 8 } },
                    h("label", { className: "dru-ia-label", htmlFor: "dru-wecom-url" }, "服务地址（可选，高级）"),
                    h("input", {
                      id: "dru-wecom-url", className: "dru-ia-input", type: "url", value: imBotsUrl,
                      placeholder: "默认使用企业微信官方接口，一般无需填写", autoComplete: "off", spellCheck: false,
                      "aria-invalid": fieldErr.url ? "true" : "false",
                      onChange: function (e) { setImBotsUrl(e.target.value); }
                    }),
                    fieldErr.url ? h("div", { className: "dru-ia-err", role: "alert" }, fieldErr.url) : null))
              : null
          ),
          stateLine
        ] }));
      }

      /** 「微信机器人（扫码绑定）」步骤：复用既有 WeChatBotSection；未登录时给登录入口（不再隐藏功能）。 */
      function renderWechatStep(close) {
        return iaDialog(Object.assign({}, {
          title: "微信机器人（扫码绑定）",
          sub: "扫码绑定后，任务完成/出错/需要拍板时会推到你的微信",
          onClose: close,
          foot: h("button", { type: "button", className: "dru-ia-btn", onClick: function () { setIaChStep("list"); } }, "返回平台列表")
        }, { children: [loggedIn
            ? h(WeChatBotSection, { embedded: true })
            : h("div", { className: "dru-ia-empty" },
                druIcon("user", 24),
                h("div", { className: "dru-ia-empty-title" }, "登录后可绑定微信机器人"),
                h("div", null, "微信通道需要账号身份（用来把你的电脑和微信对上）。登录后回到这里即可扫码绑定。"),
                h("button", {
                  type: "button", className: "dru-ia-btn is-primary",
                  onClick: function () { setIaModal("account"); setIaChStep("list"); }
                }, "去登录"))] }));
      }

      // ══════════════════════════════════════════════════════════════════════════════════
      // 钉钉 / 飞书（2026-11-08）：与 wecom 并列的两条通道；飞书 SDK 走「按需下载」。
      // ══════════════════════════════════════════════════════════════════════════════════

      /** 飞书官方文档（配置页顶部固定展示；外链一律 target=_blank + rel=noopener）。 */
      var FEISHU_DOCS = {
        // 业主给的两个官方入口（必须出现在配置流程里）
        createApp: "https://open.feishu.cn/app?lang=zh-CN",
        cardBot: "https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start/develop-a-card-interactive-bot"
      };
      /** 主路径只有 3 件事（业主：接收人参数用户根本不知道怎么获取，别让用户配）。 */
      var FEISHU_MAIN_STEPS = [
        "创建企业自建应用（打开上面的「创建应用」链接）",
        "复制应用凭证里的 App ID / App Secret",
        "填到下面两个框，点「保存并连接」——接收群/私聊会自动发现，不用你配"
      ];
      /** 细步骤（折叠）：开机器人能力 / 权限 / 事件与回调切长连接 / 发布。 */
      var FEISHU_DETAIL_STEPS = [
        "开通机器人能力：应用功能 → 机器人 → 启用",
        "申请权限：收 p2p / 群@消息，发 im:message:send_as_bot",
        "事件配置：订阅方式选「长连接」，添加「接收消息 v2.0」",
        "回调配置：订阅方式选「长连接」，添加 card.action.trigger",
        "发布版本：版本管理与发布 → 创建版本 → 申请发布（管理员审核）"
      ];

      /** GET /dsh-remote/im-deps：飞书 SDK 是否已装 + phase（下载进度轮询用）。 */
      function loadImDeps() {
        return api("/dsh-remote/im-deps").then(function (b) {
          var f = b && b.feishu;
          if (f) setImDeps(f);
          return f || null;
        }).catch(function () { return null; });
      }

      /** 触发飞书 SDK 下载（后台 npm install；进度靠轮询 im-deps 的 phase）。 */
      function startFeishuDownload() {
        if (imPlatBusy) return;
        setImPlatBusy("deps");
        setImPlatMsg({ kind: "ok", text: "正在下载依赖（约 41MB，仅装一次）…" });
        post("/dsh-remote/im-deps/feishu", {}).then(function (b) {
          if (b && b.deps && b.deps.feishu) setImDeps(b.deps.feishu);
          loadImDeps();
        }).catch(function (e) {
          setImPlatMsg({ kind: "err", text: "下载失败：" + ((e && e.message) || e) + "（可重试）" });
        }).finally(function () { setImPlatBusy(""); });
      }

      /** 依赖下载中：每 ~900ms 轮询一次 phase；失败/完成后自动停。 */
      useEffect(function () {
        if (iaModal !== "channel" || iaChStep !== "feishu") return undefined;
        var phase = imDeps && imDeps.phase;
        if (phase !== "downloading" && phase !== "installing") return undefined;
        var t = null;
        try {
          t = setTimeout(function () { loadImDeps(); }, 900);
        } catch (e) { /* 忽略 */ }
        return function () { try { if (t) clearTimeout(t); } catch (e) { /* 忽略 */ } };
      }, [iaModal, iaChStep, imDeps]);

      /** 钉钉表单提交体（空 secret = 不修改，与 wecom 一致）。 */
      function imDingPayload() {
        return {
          clientId: String(imDingId || "").trim(),
          clientSecret: String(imDingSecret || ""),
          robotCode: String(imDingRobot || "").trim()
        };
      }
      /** 飞书表单提交体。 */
      function imFeishuPayload() {
        // 只提交两个凭据：接收群/私聊由桥侧自动发现（业主：不让用户填不知道怎么获取的 ID）。
        return {
          appId: String(imFeishuAppId || "").trim(),
          appSecret: String(imFeishuSecret || "")
        };
      }
      function imPlatFieldErrOf(code) {
        var map = {
          missing_client_id: "clientId", missing_client_secret: "clientSecret", missing_robot_code: "robotCode",
          missing_app_id: "appId", missing_app_secret: "appSecret", missing_receive_id: "receiveId",
          invalid_receive_id_type: "receiveIdType"
        };
        return map[String(code || "")] || "";
      }
      var IM_PLAT_FIELD_NAMES = {
        clientId: "Client ID", clientSecret: "Client Secret", robotCode: "Robot Code",
        appId: "App ID", appSecret: "App Secret", receiveId: "接收人", receiveIdType: "接收对象类型"
      };

      /**
       * 保存 / 测试（钉钉·飞书共用）。
       * @param {"dingtalk"|"feishu"} platform
       * @param {"save"|"test"} mode  save=只保存；test=先保存再连接测试（「保存并连接」）
       */
      function saveImPlatform(platform, mode) {
        if (imPlatBusy) return;
        var cfg = platform === "dingtalk" ? imDingPayload() : imFeishuPayload();
        setImPlatBusy(mode === "test" ? "test" : "save");
        setImPlatMsg(null);
        setImPlatErr({});
        // ⚠️ 必须是 PUT：/dsh-remote/im-bots 在节点半按 method 分发（GET/PUT），POST 会被 405。
        api("/dsh-remote/im-bots", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ platform: platform, config: cfg })
        }, 15000).then(function () {
          if (mode !== "test") {
            setImPlatMsg({ kind: "ok", text: "已保存（配置只在本机，Secret 不会回显）" });
            return loadImBots();
          }
          return post("/dsh-remote/im-bots/test", { platform: platform, config: cfg }, 15000).then(function (r) {
            if (r && r.connected) setImPlatMsg({ kind: "ok", text: "已连接，消息可以正常收发了" });
            else setImPlatMsg({ kind: "warn", text: "已保存，但连接还没成功" + (r && r.lastError ? "：" + r.lastError : "（稍后自动重试）") });
            return loadImBots();
          });
        }).catch(function (e) {
          var body = (e && e.body) || {};
          var code = String(body.error || "");
          var field = imPlatFieldErrOf(code);
          if (field) {
            var errs = {}; errs[field] = String(body.message || "请填写完整");
            setImPlatErr(errs);
            setImPlatMsg({ kind: "err", text: "请补全：" + IM_PLAT_FIELD_NAMES[field] });
          } else {
            setImPlatMsg({ kind: "err", text: "保存失败：" + (body.message || (e && e.message) || "未知错误") });
          }
          return null;
        }).finally(function () { setImPlatBusy(""); });
      }

      /** 平台状态行（连接中 / 已连接 / 失败；文案面向非技术用户）。 */
      function imPlatStateLine(st) {
        if (imPlatBusy === "test") return h("div", { className: "dru-ia-state", role: "status" }, h("span", { className: "dru-spin" }), "正在连接…（最多 10 秒）");
        if (imPlatMsg) return h("div", { className: "dru-ia-state " + (imPlatMsg.kind === "ok" ? "is-ok" : imPlatMsg.kind === "warn" ? "is-warn" : "is-err"), role: "status" }, imPlatMsg.text);
        if (st && st.connected) return h("div", { className: "dru-ia-state is-ok", role: "status" }, druIcon("check"), "已连接");
        if (st && st.lastError) return h("div", { className: "dru-ia-state is-err", role: "status" }, "上次连接失败：" + st.lastError);
        return null;
      }

      /** 中文人话错误映射（客户端兜底：错误框里绝不出现裸 code/ok/英文原文）。 */
      var IM_HUMAN_ERR = {
        network_error: "连不上钉钉接口，请检查网络后重试",
        dingtalk_api_rejected: "钉钉拒绝了请求，请稍后重试",
        expired: "授权已过期，点「重试扫码」生成新的授权链接",
        cancelled: "这次授权已被新的授权取代，请用最新链接完成确认",
        write_failed: "凭据保存失败（磁盘/权限问题），请检查后重试"
      };
      function imHumanErr(code, message) {
        var c = String(code || "");
        var m = String(message || "").trim();
        var looksHuman = /[\u4e00-\u9fa5]/.test(m) && !/^\s*[{[]/.test(m);
        if (looksHuman) return m;
        return IM_HUMAN_ERR[c] || "操作失败，请稍后重试";
      }

      /** 钉钉扫码授权（2026-11-08 架构修正：委托桥侧持久化授权）。
       *  面板只做三件事：写 begin 命令 → 轮询状态文件 → 展示。授权会话在桥那边落盘续轮询，
       *  关面板/宿主重启都不会丢（用户"钉钉说成功、我们没接住"的根因）。 */
      function startDingAuth() {
        if (imPlatBusy) return;
        setImPlatBusy("auth");
        setImPlatMsg(null);
        setImPlatErr({});
        post("/dsh-remote/im-dingtalk-auth/begin", {}).then(function (b) {
          if (!b || b.ok !== true) {
            setImDingAuth(null);
            setImPlatMsg({ kind: "err", text: "发起授权失败：" + imHumanErr(b && b.code, b && b.message) });
            return;
          }
          // begin 只写命令文件；URL/剩余时间要等桥跑完写进状态文件 → 由轮询拿
          setImDingAuth({
            phase: "waiting", url: "", startedAt: Date.now(),
            expiresAt: Date.now() + 15 * 60 * 1000, remainingSec: 0, error: ""
          });
        }).catch(function (e) {
          setImDingAuth(null);
          var body = (e && e.body) || {};
          setImPlatMsg({ kind: "err", text: "发起授权失败：" + imHumanErr(body.code || (e && e.code), body.message || (e && e.message)) });
        }).finally(function () { setImPlatBusy(""); });
      }
      /** 读一次桥写的授权进度（GET status → 状态文件；不自己 poll 钉钉）。 */
      function pollDingAuth(manual) {
        var a = imDingAuth;
        if (!a || a.phase !== "waiting") return;
        api("/dsh-remote/im-dingtalk-auth/status").then(function (b) {
          var st2 = String((b && b.state) || "idle");
          if (st2 === "success") {
            setImDingAuth(null);   // 成功后自动收起授权块
            setImPlatMsg({
              kind: "ok",
              text: "已连接" + (b.clientIdTail ? " · Client ID 尾号 " + b.clientIdTail : "") + " · 来源：扫码创建"
            });
            loadImBots();
            return;
          }
          if (st2 === "failed" || st2 === "expired") {
            setImDingAuth({
              phase: "failed", url: a.url, startedAt: a.startedAt, expiresAt: a.expiresAt,
              remainingSec: 0, error: imHumanErr(st2, b && b.message)
            });
            return;
          }
          // waiting / idle（桥还没开始）：刷新 url 与剩余时间，继续等
          setImDingAuth({
            phase: "waiting",
            url: String((b && b.url) || a.url || ""),
            startedAt: a.startedAt || Date.now(),
            expiresAt: Number(b && b.expiresAt) || a.expiresAt || (Date.now() + 15 * 60 * 1000),
            remainingSec: Number(b && b.remainingSec) || 0,
            error: "", polledAt: Date.now()
          });
        }).catch(function (e) {
          if (manual) {
            var body = (e && e.body) || {};
            setImPlatMsg({ kind: "warn", text: "检查失败：" + imHumanErr(body.code, body.message || (e && e.message)) + "（可再试）" });
          }
        });
      }
      /** 等待确认中：每 2s 读一次状态（桥后台在推进）；**最多自动看 15 分钟后停止**，手动按钮仍在。 */
      useEffect(function () {
        if (iaModal !== "channel" || iaChStep !== "dingtalk") return undefined;
        if (!imDingAuth || imDingAuth.phase !== "waiting") return undefined;
        var waited = Date.now() - (imDingAuth.startedAt || Date.now());
        if (waited > 15 * 60 * 1000) return undefined;
        var t = null;
        try { t = setTimeout(function () { pollDingAuth(false); }, 2000); } catch (e) { /* 忽略 */ }
        return function () { try { if (t) clearTimeout(t); } catch (e) { /* 忽略 */ } };
      }, [iaModal, iaChStep, imDingAuth]);

      /** 取消授权：写 cancel 命令（桥停轮询 + 删持久化会话）。 */
      function cancelDingAuth() {
        post("/dsh-remote/im-dingtalk-auth/cancel", {}).catch(function () { /* 桥不在也不影响面板收起 */ })
          .finally(function () {
            setImDingAuth(null);
            setImPlatMsg({ kind: "ok", text: "已取消本次扫码授权" });
          });
      }

      /** 钉钉手动创建 7 步（2026-11-08 业主给的官方链接；每步一句 + 链接）。 */
      var DINGTALK_STEPS = [
        { t: "用钉钉账号登录开发者后台", url: "https://open-dev.dingtalk.com/" },
        { t: "「应用开发 → 企业内部应用 → 钉钉应用 → 创建应用」，起个名字保存", url: "https://open.dingtalk.com/document/orgapp/create-an-application" },
        { t: "「基础信息 → 凭证与基础信息」复制 Client ID / Client Secret（Secret 只显示一次，丢了要重置）", url: "" },
        { t: "「应用能力 → 机器人」开启机器人配置（名称/图标/简介/预览图）", url: "https://open.dingtalk.com/document/orgapp/add-application-capabilities" },
        { t: "「消息接收模式」必须选 Stream 模式（不要选 HTTP、不要填地址），保存并发布机器人", url: "https://open.dingtalk.com/document/orgapp/configure-the-robot-application" },
        { t: "同一页找到 Robot Code（一般与 Client ID 相同）一起填", url: "https://open.dingtalk.com/document/orgapp/faq-robot" },
        { t: "「应用发布 → 版本管理与发布 → 创建新版本 → 发布」，回来点「测试连接」", url: "https://open.dingtalk.com/document/orgapp/robot-receive-message" }
      ];
      /** 三个高频坑（折叠底部，警示样式）。 */
      var DINGTALK_PITFALLS = [
        "建错机器人：群设置里加的「自定义机器人」只有 webhook 地址，没有 Client ID/Secret，也不可能长连接",
        "只保存没发布：机器人发布 + 应用版本发布是两步，漏任一步会 400 或群里搜不到机器人",
        "模式选错/凭证脏：消息接收模式留 HTTP、Secret 复制带空格、开了 IP 白名单 → 都会「连不上但报错含糊」；建议「连接成功才放行」"
      ];

      /** 钉钉能力行：缺 Robot Code 时置灰并提示（业主：补 Robot Code 可开启）。 */
      function dingCapabilityRow(label, enabled, hint) {
        return h("div", {
          className: "dru-ia-state" + (enabled ? "" : " is-disabled"),
          "aria-disabled": enabled ? "false" : "true",
          title: enabled ? "" : hint
        },
          druIcon(enabled ? "check" : "alert"),
          label,
          enabled ? null : h("span", { className: "dru-ia-badge" }, hint));
      }

      /** 钉钉配置页：主路径 = 扫码一键创建；手动创建 7 步 + 三个坑折叠在「高级」。 */
      function renderDingtalkStep(close) {
        var d = (imBots && imBots.dingtalk) || {};
        var st = (imBots && imBots.status && imBots.status.dingtalk) || {};
        var err = imPlatErr || {};
        var auth = imDingAuth;
        var authStatus = st.auth || {};
        var sourceText = (st.credentialSource || d.credentialSource) === "scan" ? "扫码创建"
          : (st.credentialSource || d.credentialSource) === "manual" ? "手动填写" : "";
        var clientTail = String(d.clientId || "").length > 4 ? String(d.clientId).slice(-4) : String(d.clientId || "");
        // Robot Code 是否已配置：优先用桥状态；旧桥没这个字段时退回配置里的 robotCode。
        var robotCodeOk = st.robotCodeConfigured === true || !!String(d.robotCode || "").trim();
        var caps = st.capabilities || null;
        return iaDialog(Object.assign({}, {
          title: "钉钉机器人",
          sub: "不用去开发者后台创建应用：扫码点一下就会自动创建机器人",
          onClose: close,
          foot: [
            h("button", {
              type: "button", className: "dru-ia-btn is-primary", disabled: imPlatBusy !== "",
              onClick: function () { if (!auth || auth.phase !== "waiting") startDingAuth(); }
            }, imPlatBusy === "auth" ? "正在生成授权链接…" : (auth && auth.phase === "waiting" ? "重新发起扫码" : "用钉钉扫码，一键创建机器人")),
            h("button", { type: "button", className: "dru-ia-btn is-ghost", onClick: function () { close(); } }, "关闭")
          ]
        }, { children: [
          // 判断口诀（醒目）：帮用户尽早排除"群 webhook 机器人"这个错误方向
          h("div", { className: "dru-ia-state is-warn", role: "note" },
            "要你填「消息接收地址」的，就是群 webhook 机器人——那种不能长连接，请退出重来"),
          h("div", { className: "dru-ia-hint" },
            "官方入口：",
            h("a", { className: "dru-ia-tier-link", href: "https://open.dingtalk.com/", target: "_blank", rel: "noopener" }, "钉钉开放平台"),
            " · ",
            h("a", { className: "dru-ia-tier-link", href: "https://open-dev.dingtalk.com/", target: "_blank", rel: "noopener" }, "开发者后台")),
          // 状态行（2026-11-08 业主："未配置"不许说成"连接失败"）：
          //   · 没有任何凭据 → 「未配置」（不是错误）
          //   · 桥明确报 failed/error → 「连接失败：<中文人话>」
          //   · 有凭据/已连接 → 「已连接 · Client ID 尾号 · 来源：…」
          (function () {
            var configured = !!d.enabled || !!d.hasSecret || !!String(d.credentialSource || "").trim();
            // 授权会话状态优先：failed/expired 是"授权"失败，不是"连接"失败（措辞不能混）
            if (authStatus.state === "failed") {
              return h("div", { className: "dru-ia-state is-err", role: "status" }, "授权失败：" + imHumanErr("", String(authStatus.message || "")));
            }
            if (authStatus.state === "expired") {
              return h("div", { className: "dru-ia-state is-warn", role: "status" }, "授权已过期：" + imHumanErr("expired", String(authStatus.message || "")) + "（点下方按钮可重新获取链接）");
            }
            var failState = st.state === "failed" || st.state === "error";
            if (!configured) return h("div", { className: "dru-ia-state" }, druIcon("chat"), "未配置：点下方按钮扫码创建机器人");
            if (failState) {
              var human = imHumanErr("", String(st.lastError || ""));
              return h("div", { className: "dru-ia-state is-err", role: "status" }, "连接失败：" + human);
            }
            var tailBit = clientTail ? " · Client ID 尾号 " + clientTail : "";
            var srcBit = sourceText ? " · 来源：" + sourceText : "";
            if (st.connected) return h("div", { className: "dru-ia-state is-ok" }, druIcon("check"), "已连接" + tailBit + srcBit);
            return h("div", { className: "dru-ia-state" }, druIcon("chat"), "已保存凭据，等待连接…" + tailBit + srcBit);
          })(),
          // 扫码授权中（桥侧持久化：begin 只写命令，URL 等桥跑完写进状态 → 轮询拿）
          (auth && auth.phase === "waiting")
            ? h("div", { className: "dru-ia-field" },
                h("div", { className: "dru-ia-state", role: "status" }, h("span", { className: "dru-spin" }),
                  !auth.url
                    ? "正在生成授权链接…（桥正在创建，约需几秒）"
                    : (auth.remainingSec > 0
                        ? "等待你在钉钉里确认…（剩余约 " + Math.max(1, Math.round(auth.remainingSec / 60)) + " 分钟；用手机钉钉扫码或打开链接）"
                        : "等待你在钉钉里确认…（用手机钉钉扫码，或复制链接到手机打开）")),
                h("div", { className: "dru-ia-hint" }, "关掉面板也不影响：桥会继续等你在钉钉里确认，回来点「我已完成授权，检查一下」即可。"),
                (function () {
                  var waitedMin = Math.floor((Date.now() - (auth.startedAt || Date.now())) / 60000);
                  return waitedMin >= 15
                    ? h("div", { className: "dru-ia-hint" }, "已等待 " + waitedMin + " 分钟：自动刷新先停下（桥仍在继续），完成确认后点「我已完成授权，检查一下」。")
                    : null;
                })(),
                auth.url
                  ? h("div", { className: "dru-copy-row" },
                      h("div", { className: "dru-copy-box" },
                        h("span", { className: "dru-link-val" }, auth.url),
                        h("button", {
                          type: "button", className: "dru-copy-btn", "aria-label": "复制授权链接",
                          onClick: function () {
                            copyText(auth.url).then(function (ok) { if (!ok) setImPlatMsg({ kind: "err", text: "复制失败：请手动选中链接复制" }); });
                          }
                        }, "复制授权链接")),
                      h("div", { className: "dru-actions", style: { marginTop: 8 } },
                        h("a", { className: "dru-ia-btn is-primary", href: auth.url, target: "_blank", rel: "noopener" }, "在浏览器打开授权页"),
                        h("button", { type: "button", className: "dru-ia-btn is-primary", onClick: function () { pollDingAuth(true); } }, "我已完成授权，检查一下"),
                        h("button", { type: "button", className: "dru-ia-btn", onClick: cancelDingAuth }, "取消授权")))
                  : h("div", { className: "dru-actions", style: { marginTop: 8 } },
                      h("button", { type: "button", className: "dru-ia-btn is-primary", onClick: function () { pollDingAuth(true); } }, "我已完成授权，检查一下"),
                      h("button", { type: "button", className: "dru-ia-btn", onClick: cancelDingAuth }, "取消授权")))
            : null,
          (auth && auth.phase === "failed")
            ? h("div", { className: "dru-ia-field" },
                h("div", { className: "dru-ia-state is-err", role: "alert" }, "授权失败：" + (imHumanErr("", auth.error) || "请重试")),
                h("button", { type: "button", className: "dru-ia-btn", onClick: function () { startDingAuth(); } }, "重试扫码授权"))
            : null,
          // 能力：主动推送 / 卡片（缺 Robot Code 时置灰，提示补 Robot Code）
          h("div", { className: "dru-ia-field" },
            h("div", { className: "dru-ia-label" }, "机器人能力"),
            dingCapabilityRow("主动推送（任务完成/出错通知）", robotCodeOk && (!caps || caps.openapi !== false), "补 Robot Code 可开启"),
            dingCapabilityRow("卡片交互（审批卡片，点按钮放行/拒绝）", robotCodeOk && (!caps || caps.card !== false), "补 Robot Code 可开启")),
          // 高级：手动创建（7 步 + 三个坑 + 手动填凭据；默认折叠）
          h("div", { className: "dru-ia-field" },
            h("button", {
              type: "button", className: "dru-ia-disclose", "aria-expanded": imDingManual ? "true" : "false",
              onClick: function () { setImDingManual(!imDingManual); }
            }, "高级：去开发者后台手动创建（或手动填凭据）", druIcon(imDingManual ? "left" : "right")),
            imDingManual
              ? h("div", null,
                  h("ol", { className: "dru-ia-steps" }, DINGTALK_STEPS.map(function (stp, i) {
                    return h("li", { key: "dt" + i }, stp.t,
                      stp.url
                        ? h("a", { className: "dru-ia-tier-link", href: stp.url, target: "_blank", rel: "noopener", style: { marginLeft: 6 } }, "官方文档")
                        : null);
                  })),
                  // 三个高频坑（警示）
                  h("div", { className: "dru-ia-state is-warn", role: "alert" },
                    h("div", null, "三个高频坑："),
                    h("ol", { className: "dru-ia-steps" }, DINGTALK_PITFALLS.map(function (t, i) {
                      return h("li", { key: "pf" + i }, t);
                    }))),
                  // 手动填三层字段（已有应用的兜底）
                  h("div", { className: "dru-ia-hint" }, "已有钉钉应用的话可以手填：Client ID/Secret 就是 AppKey/AppSecret；Robot Code 在机器人页复制。"),
                  iaField("Client ID（= AppKey）", "dru-ding-client", h("input", {
                    id: "dru-ding-client", className: "dru-ia-input", type: "text", value: imDingId, autoComplete: "off", spellCheck: false,
                    placeholder: "钉钉应用 AppKey", "aria-invalid": err.clientId ? "true" : "false",
                    onChange: function (e) { setImDingId(e.target.value); }
                  }), err.clientId || ""),
                  iaField("Client Secret（= AppSecret）", "dru-ding-secret", h("input", {
                    id: "dru-ding-secret", className: "dru-ia-input", type: "password", value: imDingSecret, autoComplete: "new-password", spellCheck: false,
                    placeholder: d.hasSecret ? "已保存（留空表示不修改）" : "钉钉应用 AppSecret", "aria-invalid": err.clientSecret ? "true" : "false",
                    onChange: function (e) { setImDingSecret(e.target.value); }
                  }), err.clientSecret || "", "只保存在本机；已保存的 Secret 永远不回显。"),
                  iaField("Robot Code", "dru-ding-robot", h("input", {
                    id: "dru-ding-robot", className: "dru-ia-input", type: "text", value: imDingRobot, autoComplete: "off", spellCheck: false,
                    placeholder: "机器人编码（开放平台 → 机器人页复制）", "aria-invalid": err.robotCode ? "true" : "false",
                    onChange: function (e) { setImDingRobot(e.target.value); }
                  }), err.robotCode || "", "三个字段都要填。"),
                  h("div", { className: "dru-actions", style: { marginTop: 8 } },
                    h("button", { type: "button", className: "dru-ia-btn is-primary", disabled: imPlatBusy !== "", onClick: function () { saveImPlatform("dingtalk", "test"); } },
                      imPlatBusy === "test" ? "连接中…" : "保存并连接"),
                    h("button", { type: "button", className: "dru-ia-btn", disabled: imPlatBusy !== "", onClick: function () { saveImPlatform("dingtalk", "save"); } },
                      imPlatBusy === "save" ? "保存中…" : "仅保存")))
              : null),
          // 平台级消息（中文人话；绝不裸渲染 ok/code）
          imPlatMsg
            ? h("div", { className: "dru-ia-state " + (imPlatMsg.kind === "ok" ? "is-ok" : imPlatMsg.kind === "warn" ? "is-warn" : "is-err"), role: "status" },
                imPlatMsg.text)
            : null
        ] }));
      }

      /** 飞书 SDK 依赖未安装时的那一屏（按需下载，不装也能用其它通道）。 */
      function renderFeishuDepsGate(close) {
        var deps = imDeps || {};
        var running = deps.phase === "downloading" || deps.phase === "installing";
        return iaDialog(Object.assign({}, {
          title: "飞书机器人",
          sub: "首次使用需要先下载依赖（约 41MB，仅装一次）",
          onClose: close,
          foot: [
            h("button", { type: "button", className: "dru-ia-btn is-primary", disabled: imPlatBusy !== "" || running, onClick: startFeishuDownload },
              running ? "下载中…" : (deps.phase === "failed" ? "重试下载" : "下载依赖")),
            h("button", { type: "button", className: "dru-ia-btn", onClick: function () { setIaChStep("list"); } }, "返回平台列表")
          ]
        }, { children: [
          h("div", { className: "dru-ia-state" }, druIcon("bell"),
            running ? "正在下载并安装（约 41MB，仅装一次）…" : (deps.phase === "failed" ? "上次下载失败" : "还没有安装飞书依赖")),
          deps.lastError ? h("div", { className: "dru-ia-state is-err", role: "alert" }, deps.lastError) : null,
          h("div", { className: "dru-ia-hint" }, "下载的是飞书官方 Node SDK，仅装在这个插件自己的目录里，不影响其它插件和系统环境。"),
          h("div", { className: "dru-ia-hint" }, "不下载也能用其它通道：企业微信、钉钉都可正常配置；飞书随时回来装即可，不会影响已有通知。")
        ] }));
      }

      /** 飞书配置页（依赖已装）：官方文档 + 3 步主路径（细步骤折叠）+ 只有 App ID / App Secret。 */
      function renderFeishuStep(close) {
        var deps = imDeps || {};
        if (deps.installed !== true) return renderFeishuDepsGate(close);
        var f = (imBots && imBots.feishu) || {};
        var st = (imBots && imBots.status && imBots.status.feishu) || {};
        var err = imPlatErr || {};
        // 自动绑定状态（业主：接收人不需要用户填，由插件自动发现）
        var bindLine = (function () {
          var bound = String(st.boundChatId || "").trim();
          if (!bound) return h("div", { className: "dru-ia-state" }, druIcon("chat"),
            "连接后会自动绑定你的机器人所在群/你与机器人的私聊（不需要操作）");
          var type = String(st.boundChatType || "").toLowerCase();
          var src = String(st.receiveIdSource || "").toLowerCase();
          var isP2p = type === "p2p" || src === "p2p" || src === "private";
          var name = isP2p ? "私聊" : (/^oc_/.test(bound) || /^ou_/.test(bound) ? ("群 " + iaShortId(bound)) : bound);
          return h("div", { className: "dru-ia-state is-ok" }, druIcon("check"),
            "已自动绑定：" + name,
            src ? h("span", { className: "dru-ia-hint", style: { marginLeft: 6 } }, "（自动发现，无需配置）") : null);
        })();
        return iaDialog(Object.assign({}, {
          title: "飞书机器人",
          sub: "依赖已就绪（v" + (deps.version || f.sdkVersion || "?") + "）；只需填 App ID 与 App Secret",
          onClose: close,
          foot: [
            h("button", { type: "button", className: "dru-ia-btn is-primary", disabled: imPlatBusy !== "", onClick: function () { saveImPlatform("feishu", "test"); } },
              imPlatBusy === "test" ? "连接中…" : "保存并连接"),
            h("button", { type: "button", className: "dru-ia-btn", disabled: imPlatBusy !== "", onClick: function () { saveImPlatform("feishu", "save"); } },
              imPlatBusy === "save" ? "保存中…" : "仅保存"),
            h("button", { type: "button", className: "dru-ia-btn is-ghost", disabled: imPlatBusy !== "", onClick: function () {
              if (imPlatBusy) return;
              setImPlatBusy("test"); setImPlatMsg(null);
              post("/dsh-remote/im-bots/test", { platform: "feishu" }, 15000).then(function (r) {
                setImPlatMsg({ kind: r && r.connected ? "ok" : "warn", text: r && r.connected ? "已连接" : ("连接失败" + (r && r.lastError ? "：" + r.lastError : "（稍后自动重试）")) });
              }).catch(function (e) { setImPlatMsg({ kind: "err", text: "测试失败：" + ((e && e.message) || e) }); })
                .finally(function () { setImPlatBusy(""); });
            } }, "测试")
          ]
        }, { children: [
          // 官方入口固定顶部（业主给的两个链接）
          h("div", { className: "dru-ia-hint" },
            "官方入口：",
            h("a", { className: "dru-ia-tier-link", href: FEISHU_DOCS.createApp, target: "_blank", rel: "noopener" }, "创建企业自建应用"),
            " · ",
            h("a", { className: "dru-ia-tier-link", href: FEISHU_DOCS.cardBot, target: "_blank", rel: "noopener" }, "卡片交互机器人文档")),
          // 主路径只有 3 件事；细步骤折叠（业主：别让用户读 8 步才敢动手）
          h("div", { className: "dru-ia-field" },
            h("div", { className: "dru-ia-hint" }, "三步就能用："),
            h("ol", { className: "dru-ia-steps" }, FEISHU_MAIN_STEPS.map(function (t, i) {
              return h("li", { key: "m" + i }, t);
            })),
            h("button", {
              type: "button", className: "dru-ia-disclose", "aria-expanded": imFeishuWizard ? "true" : "false",
              onClick: function () { setImFeishuWizard(!imFeishuWizard); }
            }, "细步骤（机器人能力 / 权限 / 长连接 / 发布）", druIcon(imFeishuWizard ? "left" : "right")),
            imFeishuWizard
              ? h("div", null,
                  h("ol", { className: "dru-ia-steps" }, FEISHU_DETAIL_STEPS.map(function (t, i) {
                    return h("li", { key: "d" + i }, t);
                  })),
                  h("div", { className: "dru-ia-state is-warn", role: "note" },
                    "顺序很重要：保存事件/回调配置时飞书的「长连接必须已在线」——",
                    "请**先在上面填凭据点「保存并连接」让插件连上**，再回飞书后台保存事件配置；顺序反了会保存失败。"))
              : null),
          // 自动绑定状态行（不再让用户填接收人）
          bindLine,
          iaField("App ID", "dru-fs-appid", h("input", {
            id: "dru-fs-appid", className: "dru-ia-input", type: "text", value: imFeishuAppId, autoComplete: "off", spellCheck: false,
            placeholder: "cli_xxxxxxxx", "aria-invalid": err.appId ? "true" : "false",
            onChange: function (e) { setImFeishuAppId(e.target.value); }
          }), err.appId || ""),
          iaField("App Secret", "dru-fs-secret", h("input", {
            id: "dru-fs-secret", className: "dru-ia-input", type: "password", value: imFeishuSecret, autoComplete: "new-password", spellCheck: false,
            placeholder: f.hasSecret ? "已保存（留空表示不修改）" : "从应用详情 → 凭证与基础信息复制",
            "aria-invalid": err.appSecret ? "true" : "false",
            onChange: function (e) { setImFeishuSecret(e.target.value); }
          }), err.appSecret || "", "只保存在本机；已保存的 Secret 永远不回显。"),
          imPlatStateLine(st)
        ] }));
      }

      /** 还没支持的平台：只给**诚实**的空状态（说明 + 反馈入口），绝不放假表单/假入口。 */
      function renderComingSoonStep(close, kind) {
        var meta = {
          feishu: {
            name: "飞书机器人",
            why: "飞书官方长连接接入需要企业管理员配置应用（应用凭证 + 机器人能力），接入方式与企业微信类似。"
          },
          dingtalk: {
            name: "钉钉机器人",
            why: "钉钉应用机器人需要企业管理员创建应用并开通机器人权限，接入方式与企业微信类似。"
          },
          webhook: {
            name: "高级 · Webhook",
            why: "Webhook 需要你自行提供公网 HTTPS 端点并校验签名；我们会把它作为同一条通道的高级选项。"
          }
        }[kind] || { name: "这个平台", why: "接入方式还在评估中。" };
        return iaDialog(Object.assign({}, {
          title: meta.name,
          sub: "即将支持",
          onClose: close,
          foot: [
            h("button", {
              type: "button", className: "dru-ia-btn is-primary",
              // 复用现有反馈通道：关掉弹层 → 打开反馈视图并带一句引导（不新增后端接口）
              onClick: function () {
                setIaModal(null); setIaChStep("list");
                setIaFbHint("在下面写一句「想要 " + meta.name + "」，我们会按需求排期。");
                setView("feedback");
              }
            }, "告诉我，优先支持"),
            h("button", { type: "button", className: "dru-ia-btn", onClick: function () { setIaChStep("list"); } }, "返回平台列表")
          ]
        }, { children: [
          h("div", { className: "dru-ia-empty" },
            druIcon("bell", 24),
            h("div", { className: "dru-ia-empty-title" }, meta.name + " 即将支持"),
            h("div", null, meta.why),
            h("div", { className: "dru-ia-hint", style: { marginTop: 4 } }, "现在可以先用「企业微信智能机器人」。"))
        ] }));
      }

      /** 通道弹层：平台列表 → 配置步骤（一级一屏，不做长表单堆叠）。 */
      function renderChannelModal() {
        if (iaModal !== "channel") return null;
        if (iaChStep === "wecom") return renderWecomStep(closeIAModal);
        if (iaChStep === "wechat") return renderWechatStep(closeIAModal);
        if (iaChStep === "dingtalk") return renderDingtalkStep(closeIAModal);
        if (iaChStep === "feishu") return renderFeishuStep(closeIAModal);
        if (iaChStep === "webhook") return renderComingSoonStep(closeIAModal, "webhook");
        var w = (imBots && imBots.wecom) || {};
        var ws = (imBots && imBots.status) || {};
        var wecomSub = ws.connected
          ? "已连接 · 推送消息到企业微信"
          : (w.enabled || w.hasSecret ? "已配置，等待连接" : "未配置 · 填 Bot ID 与 Secret 即可");
        var d = (imBots && imBots.dingtalk) || {};
        var f = (imBots && imBots.feishu) || {};
        var dst = (imBots && imBots.status && imBots.status.dingtalk) || {};
        var fst = (imBots && imBots.status && imBots.status.feishu) || {};
        var dingSub = dst.connected
          ? "已连接 · 推送消息到钉钉"
          : (d.enabled || d.hasSecret ? "已配置，等待连接" : "未配置 · 填 Client ID / Secret / Robot Code");
        var feishuSub = !(imDeps && imDeps.installed)
          ? "需要先下载依赖（约 41MB，仅装一次）"
          : (fst.connected ? "已连接 · 推送消息到飞书" : (f.enabled || f.hasSecret ? "已配置，等待连接" : "依赖已就绪 · 填 App ID / Secret / 接收人"));
        var resetPlatStep = function (step) {
          setIaChStep(step);
          setImPlatMsg(null);
          setImPlatErr({});
          if (step === "feishu") loadImDeps();
        };
        return iaDialog(Object.assign({}, {
          title: "通知与消息通道",
          sub: "选一个平台，让电脑端在任务完成、出错或需要拍板时主动通知你",
          onClose: closeIAModal,
          foot: h("button", { type: "button", className: "dru-ia-btn", onClick: closeIAModal }, "关闭")
        }, { children: [h("div", { className: "dru-ia-list" },
            iaChannelRow("chat", "企业微信智能机器人", wecomSub, function () { setIaChStep("wecom"); setImBotsMsg(null); setImBotsFieldErr({}); }, "配置"),
            iaChannelRow("send", "钉钉机器人", dingSub, function () { resetPlatStep("dingtalk"); }, "配置"),
            iaChannelRow("send", "飞书机器人", feishuSub, function () { resetPlatStep("feishu"); }, imDeps && imDeps.installed ? "配置" : "下载依赖"),
            iaChannelRow("chat", "微信机器人（扫码绑定）", "扫码绑定 · 在微信里收通知 / 回数字拍板", function () { setIaChStep("wechat"); }, "打开"),
            iaChannelRow("code", "高级 · Webhook", "免费 · 高级用法：自备公网端点", function () { setIaChStep("webhook"); }, "查看")
          )] }));
      }

      /** 已授权设备弹层：复用既有设备列表（渲染逻辑一行未改，只是从卡片挪进弹层）。 */
      function renderDevicesModal() {
        if (iaModal !== "devices") return null;
        return iaDialog(Object.assign({}, {
          title: "已授权设备",
          sub: "这些手机/电脑已经可以远程访问本机；撤销后需要重新授权",
          onClose: closeIAModal,
          foot: h("button", { type: "button", className: "dru-ia-btn", onClick: closeIAModal }, "完成")
        }, { children: [!loggedIn
            ? h("div", { className: "dru-ia-empty" },
                druIcon("devices", 24),
                h("div", { className: "dru-ia-empty-title" }, "登录后可查看已授权设备"),
                h("div", null, "设备列表跟账号走：登录后这里会显示每一台已授权的手机/电脑。"),
                h("button", { type: "button", className: "dru-ia-btn is-primary", onClick: function () { setIaModal("account"); } }, "去登录"))
            : h("div", null,
                h("div", { className: "dru-ia-card-actions", style: { marginBottom: 8 } },
                  h("button", {
                    type: "button", className: "dru-ia-btn", disabled: devBusy !== "",
                    onClick: function () { try { loadDevices(); } catch (e1) { /* 忽略 */ } }
                  }, "已授权设备 " + (devSessions === null ? "…" : devSessions.length) + "（刷新）")),
                devSessions === null ? h("div", { className: "dru-hint" }, "正在读取设备列表…") : renderDeviceList(),
                devMsg
                  ? h("div", { className: "dru-msg dru-msg-" + devMsg.kind, style: { marginTop: 6 } },
                      devMsg.text,
                      devMsg.retry
                        ? h("button", { type: "button", className: "dru-linkbtn", style: { marginLeft: 8 }, disabled: devBusy !== "", onClick: devMsg.retry }, devBusy === "list" ? "重试中…" : "立即重试")
                        : null)
                  : null)] }));
      }

      /** 账号弹层：登录不再隐藏任何功能 —— 未登录只是卡片写「登录后可同步」，点进来登录即可。 */
      function renderAccountModal() {
        if (iaModal !== "account") return null;
        return iaDialog(Object.assign({}, {
          title: "账号",
          sub: "登录后可同步设备、生成访问码；账号只用于你自己的设备之间同步",
          onClose: closeIAModal,
          foot: h("button", { type: "button", className: "dru-ia-btn", onClick: closeIAModal }, "完成")
        }, { children: [
          // A4：从「打开手机端 / 生成访问码」被守卫弹过来时，说明一句"为什么"（不留静默跳转）
          iaLoginWhy ? h("div", { className: "dru-ia-state is-warn", role: "status" }, iaLoginWhy) : null,
          renderAccountBody()
        ] }));
      }

      function renderIAModals() {
        return h("div", null,
          renderMobileModal(),
          renderChannelModal(),
          renderDevicesModal(),
          renderAccountModal()
        );
      }

      /**
       * 主面板：状态头 + 入口网格 + 一行文字入口（+ 折叠的高级设置）。
       * 「不做整页滚动」：这里最多两屏；细节一律进弹层（弹层内部才允许滚动）。
       */
      function renderHome() {
        return h("div", { className: "dru-ia" },
          renderSetupAlert(),
          message ? h("div", { className: "dru-msg dru-msg-" + message.kind }, message.text) : null,
          renderIAHeader(),
          renderAnnouncementsCard(),
          renderIAGrid(),
          renderIALinks(),
          // 高级设置默认折叠：**节点始终在 DOM 里**（<details> 的等价语义），
          // 但折叠时用 hidden 完全收起 —— 主面板保持清爽，键盘/读屏也不会读到隐藏内容。
          h("div", { hidden: moreOpen ? undefined : "" , "aria-hidden": moreOpen ? undefined : "true" }, renderMoreSettings())
        );
      }

      // 【自动化】待重启时自动倒计时重启(见 autoRestartCancelled 说明);倒计时只在面板可见且无其他操作时推进。
      // ⚠️ isRefreshOnly(插件更新后只需刷新)时**不**自动重启:刷新是零风险动作,重启 dsh web 会打断
      // 用户正在进行的会话,不能替他做这个决定 —— 让他点「刷新页面」即可。
      // ⚠️ isRestartHard(在线更新完成,kind="restart")同理**不**自动重启:这一种现在会在每次
      // 在线更新成功后出现,若照旧 15 秒自动重启,等于"更新完必定打断用户正在做的事"。
      useEffect(function () {
        // ⚠️ desktopHost 时**不自动重启**：桌面端重启 Host 由 Electron 托管，插件无权也不该做
        // （见 node 半 restartHarness 的说明）。此时只提示刷新页面，不再引导重开应用。
        if (!restartPending || isRefreshOnly || isRestartHard || desktopHost || busy !== "" || restartCancelled) { setRestartCountdown(null); return undefined; }
        var at = restartInfo.at || 0;
        if (autoRestartCancelled(at)) { setRestartCountdown(null); return undefined; }
        var left = Math.round(AUTO_RESTART_DELAY_MS / 1000);
        setRestartCountdown(left);
        var iv = setInterval(function () {
          if (document.hidden) return; // 用户没在看 → 暂停计时
          left -= 1;
          if (left > 0) { setRestartCountdown(left); return; }
          clearInterval(iv);
          setRestartCountdown(0);
          restartHarness(); // 已有实现:重启 + 轮询等它回来 + 自动刷新页面
        }, 1000);
        return function () { clearInterval(iv); };
      }, [restartPending, isRefreshOnly, isRestartHard, desktopHost, restartInfo.at, busy, restartCancelled]);

      // ── 📣 公告（0.6.18）：本组件的 hook 全部追加在**最后一个既有 hook 之后** ──────
      // 🔒 hook 序号铁律（见本组件顶部 2029-2036 的注释）：本组件大量 useState/useCallback/useEffect
      //    依赖稳定序号，新增 hook 只能接在**最后一个**既有 hook 后面。所以这两条放在这里
      //    （而不是紧跟上面那堆 useState）—— React 的 hook 是一条**按调用顺序**的线性表，
      //    只有"顺序稳定"才是硬要求，而"位置在末尾"是最不容易被后人插队的地方。
      var annVer = useSyncExternalStore(annSubscribe, annSnapshot); // 订阅模块级公告 store（返回值只是版本号，仅用于触发重渲染）
      // 当前展开的公告详情（null = 不展开）。点列表里的一条 → 展开详情 + （未读则）上报已读。
      var annOpenArr = useState(null); var annOpenId = annOpenArr[0]; var setAnnOpenId = annOpenArr[1];
      // 本地防抖记忆的作用域随账号/设备变化：面板拿到 status 后回填一次（见 annScopeKey 的说明）。
      useEffect(function () { annSetScope(phoneKey); }, [phoneKey]);
      // annVer 只用于让 useSyncExternalStore 的重渲染生效，本身不参与任何计算 —— 显式丢弃，免得被读成漏用。
      void annVer;

      // ── 🎉 交流群引导：hook 追加在**最后一个既有 hook 之后**（同上"hook 序号铁律"）──────
      // 触发时机 = 「面板加载完成 + 已登录 SaaS 账号」：st 由 refresh() 拉回、loggedIn 由它派生；
      // 这里不写定时器、不抢首屏（数据回调后再 setState 渲染弹层）。本地模式（自建）不弹：
      // node 半对这种模式直接回 ok:false/reason:local_mode（没有企业端账号体系）。
      var ciArr = useState(null); var ciInvite = ciArr[0]; var setCiInvite = ciArr[1]; // {qrUrl}|null
      useEffect(function () {
        if (!loggedIn || mode !== "saas") return undefined;
        var alive = true;
        ciMaybeShow().then(function (data) {
          if (!alive || !data) return;
          ciMarkSeen();        // 先标记再展示：同一次桌面会话绝不重复弹
          setCiInvite(data);
          ciReportShown();     // 看过即算（幂等）：用户不点按钮、直接关页面也不会被反复骚扰
        });
        return function () { alive = false; };
      }, [loggedIn, mode, phoneKey]);

      /** 取消本次自动重启(按事件持久化:同一 pending 事件不再自动重启)。 */
      var cancelAutoRestart = function () {
        markAutoRestartCancelled(restartInfo.at || 0);
        setRestartCancelled(true);
        setRestartCountdown(null);
      };

      /** 交流群弹窗（复用满意度弹窗的 dru-popup 视觉；点遮罩/关闭即收起）。 */

      function renderCommunityModal() {
        if (!commOpen || !(community && community.qrcode)) return null;
        var close = function () { setCommOpen(false); };
        return h("div", { className: "dru-popup", "data-dru-theme": theme, onMouseDown: function (e) { if (e.target === e.currentTarget) close(); } },
          h("div", { className: "dru-popup-card", role: "dialog", "aria-label": "加入企微交流群" },
            h("div", { className: "dru-popup-body" },
              h("div", { className: "dru-popup-icon" }, "💬"),
              h("div", { className: "dru-popup-title" }, "加入企微交流群"),
              h("div", { className: "dru-popup-sub" }, "扫码入群：安装答疑 / 使用技巧 / 版本更新 / 问题反馈"),
              h("img", { className: "dru-community-qr", src: community.qrcode, alt: "企微交流群二维码" }),
              community.wechat
                ? h("div", { className: "dru-hint", style: { marginTop: 10 } }, "二维码失效或群满，可加客服微信：" + community.wechat)
                : h("div", { className: "dru-hint", style: { marginTop: 10 } }, "二维码失效或群满，可到 GitHub 提 Issue 联系作者")
            ),
            h("div", { className: "dru-popup-foot" },
              h("span", null, "手机微信/企业微信扫码即可入群"),
              h("button", { type: "button", onClick: close }, "关闭")
            )
          )
        );
      }

      /**
       * 🎉 交流群引导弹层（使用满 2 小时后由服务端 show 触发；与上面的「加入交流群」二维码弹窗
       * 共用 dru-popup 视觉，不引入新设计语言）。
       * 关闭纪律：两个按钮 + 点遮罩都走同一个 close —— 关闭时**调用**幂等上报 shown 再收起
       * （展示时已成功报过则本地标记跳过网络；那次失败时这里正好补报）。
       * 展示时已经报过一次，所以即使这次上报失败（网络抖动）也已经是"看过即算"。
       */
      function renderCommunityInviteModal() {
        if (!ciInvite) return null;
        var close = function () { ciReportShown(); setCiInvite(null); };
        var qrUrl = ciInvite.qrUrl;
        return h("div", { className: "dru-popup", "data-dru-theme": theme, onMouseDown: function (e) { if (e.target === e.currentTarget) close(); } },
          h("div", { className: "dru-popup-card", role: "dialog", "aria-label": "加入用户交流群" },
            h("div", { className: "dru-popup-body" },
              h("div", { className: "dru-popup-title" }, "🎉 加入用户交流群"),
              h("div", { className: "dru-popup-sub" }, "在群里可以交流使用心得、提想法和建议，遇到问题也更容易找到我们"),
              qrUrl
                ? h("img", {
                    className: "dru-community-qr",
                    src: qrUrl,
                    alt: "用户交流群二维码",
                    // 二维码加载失败：只藏图片，文案与按钮照旧（绝不因为一张图挂了就把引导整块丢掉）
                    onError: function (e) { try { if (e && e.target) e.target.style.display = "none"; } catch (err) { /* 忽略 */ } }
                  })
                : null,
              h("div", { className: "dru-hint", style: { marginTop: 10 } },
                qrUrl ? "用手机微信/企业微信扫码即可入群。" : "二维码暂不可用，可稍后再看（不影响正常使用）。")
            ),
            h("div", { className: "dru-popup-actions", style: { padding: "0 22px 20px" } },
              h("button", { type: "button", className: "dru-btn dru-btn-primary", onClick: close }, "加入交流群"),
              h("button", { type: "button", className: "dru-btn dru-btn-ghost", onClick: close }, "稍后再看")
            )
          )
        );
      }

      // ── 📣 公告（0.6.18）：面板入口卡 / 详情弹窗 / 远程访问卡里的提醒入口 ──────────
      //
      // 数据来源只有一个：模块级的 annState（由 apply() 里的一次性拉取填充，见 annPull）。
      // 🔴 本卡**不主动拉取**：服务端 GET 是"判定即记账"，每打开一次面板就拉一次会把
      //    还没被用户看到的弹窗候选静默消耗掉。用户要看最新的，点卡片里的「刷新」——
      //    那是明确的主动动作（且只用于列表，绝不用它的返回值弹窗）。
      /**
       * 打开发布项详情：置 annOpenId；**未读**才上报点击（已读的重复上报只会在服务端
       * 保留首次 clicked_at，没有副作用，但白白多一次请求 —— 契约 §3 的约定是"点击即已读证据"）。
       */
      function openAnnItem(it) {
        if (!it) return;
        setAnnOpenId(it.id);
        // 2026-10-17 业主约定：**点开不等于已读** —— 点开只上报「点击」，不动「已读」。
        // 「已读」由服务端在列表/弹窗下发时记（shown），后台把已读与点击分开统计；
        // 客户端也不在本地改 unread（下一次拉取以服务端为准，避免客户端自造已读口径）。
        if (it.unread) annReportClick(it.id);
      }
      /**
       * 📣 公告卡：插在「🔑 账号」卡**之前**（运营要用户看到的东西，与"远程访问/账号"同属首屏）。
       * fail closed 的全部情形一律**整卡不渲染**（绝不留一个点进去没内容的空壳入口）：
       *   · 拉取失败 / 老服务端 404      → annState.ok === false
       *   · bubble_enabled !== true（含缺失）→ annState.bubble === false
       *   · items 为空                    → 没有可看的
       * 🔒 列表顺序**完全照搬服务端**（契约 §3：sort DESC, id DESC 即权威），客户端不得重排。
       */
      function renderAnnouncementsCard() {
        if (!annState.ok || !annState.bubble) return null;
        var items = annState.items;
        var unread = annState.unread;
        // 2026-10-25：列表为空时**保留板块**（显示「暂无公告」）而不是整卡消失 ——
        // 板块本身是用户确认"公告功能还在"的锚点，静默消失会被当成功能坏了。
        if (!items.length) {
          return card("📣 公告", [h("div", { className: "dru-hint" }, "暂无公告")]);
        }
        return card("📣 公告" + (unread > 0 ? "（" + unread + " 条未读）" : ""), [
          h("div", { className: "dru-ann-list" }, items.map(function (it) {
            return h("button", {
              key: it.id,
              type: "button",
              className: "dru-ann-item",
              onClick: function () { openAnnItem(it); }
            },
              h("span", { className: "dru-ann-item-main" },
                h("span", { className: "dru-ann-item-title" }, it.title || "(无标题公告)"),
                // 未读/置顶用**文字标签**表达（不靠颜色单独表意）
                h("span", { style: { display: "inline-flex", gap: 6, marginLeft: 8, verticalAlign: "1px" } },
                  it.unread ? h("span", { className: "dru-ann-unread" }, "未读") : null,
                  it.pinned ? h("span", { className: "dru-ann-pinned" }, "置顶") : null)
              ),
              h("span", { className: "dru-ann-item-time" }, it.created_at ? fmtDate(it.created_at) : "")
            );
          })),
        ]);
      }
      /** 公告详情（复用 .dru-popup 视觉；点遮罩/关闭即收起）。正文按**纯文本**渲染（一期不做富文本）。 */
      function renderAnnouncementDetail() {
        if (annOpenId === null) return null;
        var it = annState.items.filter(function (x) { return x.id === annOpenId; })[0];
        if (!it) return null;   // 列表被刷新掉了 → 弹层跟着消失（不留一个指向不存在条目的空壳）
        var close = function () { setAnnOpenId(null); };
        return h("div", { className: "dru-popup", "data-dru-theme": theme, onMouseDown: function (e) { if (e.target === e.currentTarget) close(); } },
          h("div", { className: "dru-popup-card", role: "dialog", "aria-label": "公告详情" },
            h("div", { className: "dru-popup-body", style: { textAlign: "left" } },
              h("div", { className: "dru-popup-title", style: { textAlign: "center" } }, it.title || "(无标题公告)"),
              it.created_at ? h("div", { className: "dru-popup-sub", style: { textAlign: "center" } }, fmtDate(it.created_at)) : null,
              it.body ? h("div", { className: "dru-ann-item-body", style: { marginTop: 8 } }, it.body) : null,
              it.image ? h("img", { className: "dru-ann-img", src: it.image, alt: "公告图片" }) : null
            ),
            h("div", { className: "dru-popup-foot" },
              h("button", { type: "button", onClick: close }, "关闭")
            )
          )
        );
      }
      /**
       * 「📱 远程访问」卡右列下方的**提醒区**（0.6.18 面板重排）：
       * 这一块原来是一大片空白（左列二维码 180px，右列 flex:1 撑满，按钮下面只剩一行 hint）。
       * 现在把"引导用户下一步做什么"的东西集中摆在这里 —— 而不是在各个位置各占一行。
       * 内容按优先级：未读公告 → 重启提醒 → 使用提示；E2EE 徽标仍在卡片顶部（避免两处重复）。
       */
      function renderAccessTips(hasKey) {
        var rows = [];
        if (annState.ok && annState.bubble && annState.unread > 0) {
          var firstUnread = annState.items.filter(function (x) { return x.unread; })[0] || null;
          rows.push(h("div", { className: "dru-access-tip-row", key: "ann" },
            h("span", null, "📣 有 ", h("b", null, String(annState.unread)), " 条未读公告"),
            firstUnread
              ? h("button", { type: "button", className: "dru-linkbtn", onClick: function () { openAnnItem(firstUnread); } }, "查看")
              : null
          ));
        }
        if (restartPending) {
          // 桌面端：刷新类照旧（刷新页面即可）；需要重启 Host 的那一类**不给「立即重启」按钮** ——
          // 桌面端 Host 由 Electron 托管，插件点了也做不到，给个点不动的按钮只会让人以为是 bug。
          // 改成只提示刷新页面（2026-10-17：不再引导重开应用）。
          // ⚠️ 非桌面端必须保持**原有判据 isRestartHard**：改成 isRefreshOnly 会让"历史遗留 kind"
          // 的文案从"刷新页面即可生效"变成"重启 dsh web 后生效" —— 属于发布版用户可见的文案变更，
          // 不该混在桌面端适配里顺手做掉。桌面端才走新文案。
          // 2026-10-17（业主）：桌面端运行环境由应用托管、更新自动热加载 ——
          // **不再引导用户重启 DeepSeek Harness**，统一只说「刷新页面即可生效」。
          // 桌面端：插件更新需要退出并重新打开应用（应用独占 profile，不能热改）；
          // 若已暂存新版本，bridge 会在应用退出后自动安装，重开即生效 —— 绝不说「刷新页面即可」。
          var restartRowText = desktopHost
            ? (desktopUpdatePending
              ? "🆕 新版本已下载：退出并重新打开 DeepSeek Harness 后自动生效（无需终端）"
              : "🔄 插件已更新：退出并重新打开 DeepSeek Harness 后生效")
            : (!isRestartHard
              ? "🔄 插件已更新：刷新页面即可生效"
              : "🔄 插件已更新：重启 dsh web 后生效");
          rows.push(h("div", { className: "dru-access-tip-row", key: "restart" },
            h("span", null, restartRowText),
            (!desktopHost || isRefreshOnly) && !desktopHost ? h("button", {
              type: "button",
              className: "dru-linkbtn",
              disabled: busy !== "",
              onClick: function () {
                if (isRefreshOnly) { try { location.reload(); } catch (e) { /* 忽略 */ } }
                else restartHarness();
              }
            }, isRefreshOnly ? "刷新页面" : "立即重启") : null
          ));
        }
        rows.push(h("div", { className: "dru-access-tip-row", key: "hint" },
          h("span", null, !serviceRunning
            ? (connInfo && connPhase !== "online"
                ? "本机后台服务正在自动准备中（" + connText + "）：连上后这个链接/二维码即可使用，无需其他操作。"
                : "本机后台服务未运行：先在下方「🖥 后台服务」卡启动。")
            : (hasKey ? "打开链接/扫码进入即登录态；同设备重复扫码只更新授权，不新增设备。" : "生成链接后即可扫码或直接打开。"))
        ));
        return h("div", { className: "dru-access-tips" },
          h("div", { className: "dru-access-tips-title" }, "接下来"),
          rows
        );
      }

      return h("div", { className: "dru-settings-section", role: "region", "aria-label": "远程访问", "data-dru-theme": theme },
        h("div", { className: "dru-settings-head" },
          h("span", { className: "dru-settings-icon" }, druIcon("phone", 20)),
          h("div", null,
            // 2026-11-07 业主：「我的插件名字叫 dsh-remote-web，这个是全名」→ 面板标题统一成品牌全名。
            h("h2", { className: "dru-settings-title" }, "dsh-remote-web"),
            h("div", { className: "dru-settings-sub" }, "远程访问：通过手机或另一台电脑远程使用同一份 dsh web，人在哪都能用（免公网 IP）"),
            h("div", { className: "dru-settings-sub" }, "装上即得专属加密地址：人在外面也能用手机全功能接管这台电脑上的 DeepSeek Harness（免内网穿透、免公网 IP、全程加密）。")
          )
        ),
        h("div", { className: "dru-settings-body" },
          renderSetupAlert(),
          restartPending
            // 【0.6.18】三种"待用户动一下"的情形，文案与主按钮**按 kind 一一对应**：
            //   · refresh（插件文件在运行中被改写）→ 软提示 + 主按钮「刷新页面」（零风险动作）
            //   · restart（在线更新刚换完插件包）  → **强提醒**（实底 + 左侧色条）+ 主按钮「立即重启」
            //   · 其它（历史遗留 kind）            → 保持旧文案，不擅自改语义
            // 位置仍在 .dru-settings-body 的首位，也就是整屏最顶 —— 这是"置顶强提醒"的落点。
            ? h("div", {
                className: "dru-restart-alert" + (isRestartHard ? " dru-restart-alert-strong" : ""),
                role: isRestartHard ? "alert" : "status"
              },
                h("span", { className: "dru-restart-alert-icon" }, (!desktopHost && isRestartHard) ? "⚠️" : "🔔"),
                h("div", { style: { flex: "1" } },
                  h("div", { className: "dru-restart-alert-title" },
                    // 2026-10-17（业主）：桌面端运行环境由应用托管、插件安装/更新自动热加载 ——
                    // **任何情况都不再引导"重启/退出重开应用"**，只说「刷新页面即可生效」。
                    // 非桌面端（自建 dsh web）保留原有 isRestartHard 判据，文案不变。
                    desktopHost
                      ? (desktopUpdatePending
                        ? "新版本已下载：退出并重新打开 DeepSeek Harness 后生效"
                        : "插件已更新：退出并重新打开 DeepSeek Harness 后生效")
                      : (isRestartHard
                        ? "插件已更新，重启 dsh web 后生效"
                        : (isRefreshOnly ? "插件已更新，刷新页面即可生效" : "需要重启 dsh web 才能载入新插件"))),
                  h("div", { className: "dru-restart-alert-sub" },
                    desktopHost
                      ? (desktopUpdatePending
                        ? "新版本已经下载到本机；DeepSeek Harness 退出后，后台服务会自动完成安装，重新打开应用即生效（无需终端，手机端连接与已登录状态都不受影响）。"
                        : "新插件已在磁盘上，但桌面应用仍在运行旧插件；退出 DeepSeek Harness 后重新打开即可载入新版（应用退出后后台服务会自动完成安装，无需终端）。")
                      : (isRestartHard
                        ? "新版本已经装到这台电脑上，但当前运行的 dsh web 还是旧代码（新的后台路由与面板要等它重新载入）。手机端连接与已登录状态都不受影响；重启期间页面会短暂断开，然后自动恢复。"
                        : (isRefreshOnly
                          ? "刚装好/刚更新的插件已在磁盘上，浏览器里的面板还是旧版本。刷新一下这个页面即可（手机端连接与已登录状态都不受影响）。"
                          : "当前运行中的 dsh web 里还没有载入这个插件。先刷新页面；如果刷新后仍然看不到面板，再重启一次 dsh web。"))),
                  // 【自动化】待重启时自动倒计时重启(用户零操作);倒计时期间可一键取消
                  restartCountdown !== null && restartCountdown > 0
                    ? h("div", { className: "dru-restart-auto", role: "status" },
                        h("span", { className: "loading" }),
                        h("span", null, "安装已完成，将在 " + restartCountdown + " 秒后自动重启 DeepSeek harness（页面会自动恢复，无需操作）"))
                    : null,
                  restartCountdown === 0
                    ? h("div", { className: "dru-restart-auto", role: "status" }, h("span", { className: "loading" }), h("span", null, "正在自动重启…"))
                    : null,
                  restartCancelled && restartCountdown === null
                    ? h("div", { className: "dru-restart-auto muted" }, "已取消自动重启 —— 你也可以随时点下面的按钮完成安装")
                    : null,
                  h("div", { className: "dru-actions", style: { marginTop: 10 } },
                    isRefreshOnly
                      ? h("button", {
                          type: "button",
                          className: "dru-btn dru-btn-primary",
                          onClick: function () { try { location.reload(); } catch (e) { /* 忽略 */ } }
                        }, "刷新页面")
                      : null,
                    // 桌面端且非"刷新即可"时**不摆重启按钮**：Host 由 Electron 托管，点了必然失败
                    // （node 半会拒绝并说明原因）。缺省为 null 是 h() 认可的"什么都不渲染"。
                    (desktopHost && !isRefreshOnly) ? null : h("button", {
                      type: "button",
                      className: "dru-btn " + (isRefreshOnly ? "dru-btn-ghost" : "dru-btn-primary"),
                      disabled: busy !== "",
                      onClick: function () { restartHarness(); }
                    }, busy === "restart" ? "重启中…"
                      : isRestartHard ? "立即重启"
                        : (restartCountdown !== null && restartCountdown > 0 ? "立即重启（不用等）" : "重启 dsh web")),
                    restartCountdown !== null && restartCountdown > 0
                      ? h("button", {
                          type: "button",
                          className: "dru-btn dru-btn-ghost",
                          onClick: cancelAutoRestart
                        }, "取消自动重启")
                      : null
                  )
                )
              )
            : null,
          // view 分派：feedback | invite | home（"wechat" 视图已不存在 —— 微信通道在通道弹层里）
          view === "feedback" ? renderFeedback()
            : view === "invite" ? renderInvite()
            : renderHome()
        ),
        // 🧭 弹层统一挂在面板根上（fixed 定位，不占布局）：任何视图下都能开、都能 Esc 关闭。
        renderIAModals(),
        // 2026-10-17（业主）：删除「重启 DeepSeek Harness」整段说明 ——
        // 桌面端运行环境由应用本身托管、插件安装/更新自动热加载，刷新页面即可；
        // 只有非桌面端（自建 dsh web）才保留重启入口，且文案只讲这一种场景。
        desktopHost ? null : h("div", { className: "dru-restart-foot" },
          h("div", { className: "dru-hint" }, "刷新页面后仍看不到面板时，才需要重启 dsh web；日常安装/更新插件会自动热加载。"),
          h("button", {
            type: "button",
            className: "dru-btn " + (restartPending ? "dru-btn-primary" : "dru-btn-ghost"),
            disabled: busy !== "",
            onClick: function () { restartHarness(); }
          }, busy === "restart" ? "重启中…" : "🔄 重启 dsh web")
        ),
        renderCommunityModal(),
        // 🎉 使用满 2 小时的交流群引导（服务端 show 决定的自动弹层；同一层，点遮罩即收起）
        renderCommunityInviteModal(),
        // 📣 公告详情弹窗（与交流群弹窗同一层：都挂在面板根上，点遮罩即收起）
        renderAnnouncementDetail()
      );
    }
    // ══ 🤖 微信机器人（「📱 远程访问」面板里的第三个 tab：微信机器人通道） ═════════
    // 【0.6.11 用户约定】「不要给它单独弄一个菜单，直接放到面板里面。在面板里单开一个
    // table 页，命名为『微信机器人通道』，并增加上微信的绿泡泡小图标，点开后可以进行绑定设置。」
    // → 不再注册第二个 settings.section 栏目（只有「远程访问」一个），本组件由通道弹层的
    //    「微信机器人（扫码绑定）」步骤以 embedded=true 作为**子组件**渲染（见 renderWechatStep）。
    // 数据全部来自同源 /dsh-remote/wechat/*（宿主半边代理 bridge 的控制面）。
    //
    // ⚠️ 令牌铁律：本组件**只**渲染 bridge 已脱敏的字段；不请求、不拼接、不缓存任何 token
    //    （宿主半边还有第二道按键名过滤，见 lib/index.js 的 scrubWeChatTokens）。
    // ⚠️ 状态模型（规格 §9）：只有**两态** —— 已绑定 / 未绑定。last_error / channel_running /
    //    cooldown_ms 只是**提示**，绝不渲染成第三种绑定状态（否则用户会以为要重新绑定）。
    // ⚠️ 主题不变量：--dru-* 令牌只声明在 .dru-settings-section / .dru-popup / .dru-nav-remote 上。
    //    · 独立态（embedded=false）：本组件就是那个根 → 必须 className=dru-settings-section + data-dru-theme；
    //    · 内嵌态（embedded=true）：外层 .dru-settings-section 是 RemoteControlSection 的根（已带
    //      data-dru-theme），这里**再嵌一层 settings-section 就是套娃**（嵌套 region + 双份内边距），
    //      所以省掉外壳与标题行；令牌照旧从外层祖先继承，不新增任何令牌声明点。
    var WECHAT_STATUS_PATH = "/dsh-remote/wechat/status";
    var WECHAT_POLL_INTERVAL_MS = 1500;
    /** 面板侧请求超时：必须**大于**宿主代理给 bind/poll 的 40s，否则面板会先掐掉一次正常的等待扫码。 */
    var WECHAT_POLL_TIMEOUT_MS = 45000;
    /**
     * 见到这些状态即**停止**绑定轮询：
     *   · confirmed / already_bound / failed —— 有结论了；
     *   · expired / verify_code_blocked / expired-giveup / verify-blocked —— bridge 已在内部换过
     *     新二维码（或已放弃），面板手里这张已经作废、用户扫不出任何东西。继续轮询等于等一个
     *     不可能发生的扫码，所以改为「如实告知 + 给一个刷新二维码的按钮」。
     *   · idle —— bridge 侧已经没有进行中的绑定。
     * 未列出的状态（wait / scaned / need_verifycode / unknown…）继续轮询；unknown 按可重试处理（§3）。
     */
    var WECHAT_POLL_STOP = ["idle", "confirmed", "already_bound", "failed", "expired", "expired-giveup", "verify-blocked", "verify_code_blocked"];

    /** 绑定阶段 → 人话（每句自带文字结论，不靠颜色单独表意）。 */
    function wechatPhaseText(phase) {
      switch (phase) {
        case "wait": return "等待手机扫码…";
        case "scaned": return "已扫码，请在手机上点「确认」；手机若显示了数字配对码，请填到下面。";
        case "need_verifycode": return "请在手机上查看数字配对码，填到下面并提交。";
        case "confirmed": return "绑定成功。";
        case "already_bound": return "这个微信机器人以前绑过，已视为绑定成功。";
        case "expired": return "二维码已过期（后台服务已自动换过一张，你手上这张已作废）。";
        case "expired-giveup": return "二维码连续失效，绑定流程已停止。";
        case "verify-blocked": return "配对码多次不正确，绑定流程已停止。";
        case "verify_code_blocked": return "配对码不正确，请输入手机上最新显示的那一串数字。";
        case "unknown": return "对方返回了无法识别的状态，还在继续等待…";
        default: return "正在进行绑定…";
      }
    }

    /** 把宿主半边的失败体解出来：code 用于分流，text 是给人看的原文（宿主已逐种情形写了人话）。 */
    function wechatErrOf(e) {
      var body = e && e.body;
      return {
        code: body && body.code ? String(body.code) : "",
        text: (e && e.message) ? String(e.message) : "本机后台服务没有响应，请稍后重试。"
      };
    }

    /** 时间戳 → 本地可读时间（拿不到就空串，绝不显示 Invalid Date）。 */
    function wechatTimeText(ms) {
      var n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return "";
      try { return new Date(n).toLocaleString(); } catch (e) { return ""; }
    }

    /** 冷却剩余毫秒 → 「约 N 分钟」（快照值；状态刷新时更新）。 */
    function wechatCooldownText(ms) {
      var n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return "";
      if (n < 60_000) return "不到 1 分钟";
      return "约 " + Math.round(n / 60_000) + " 分钟";
    }

    /**
     * 宽松读一个「条数」字段：只有真正的数字（JSON number / 纯数字串）才算权威，
     * null / "" / undefined / true 一律视为**这个字段没有** → 用 fallback。
     * 为什么要较真：旧 bridge 不认这个键时若把它当 0，面板会**藏起**真实积压（用户以为通知丢了）；
     * 反过来把字段缺失当"有积压"同样不行 —— 那会平白吓人。
     */
    function wechatCountOf(value, fallback) {
      var numeric = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
      var n = numeric ? Number(value) : NaN;
      if (!Number.isFinite(n) || n < 0) return fallback;
      return Math.floor(n);
    }

    /**
     * 🤖 微信机器人绑定面板。
     * @param {{embedded?: boolean}} [props] embedded=true（远程访问面板里的「微信机器人通道」tab）
     *   → 省掉外层 .dru-settings-section 壳与标题行（避免 settings-section 套娃）；默认独立渲染。
     *   ⚠️ embedded **只**影响返回的 JSX，绝不影响 hooks：hooks 全部无条件、两态同一顺序
     *   （在 hooks 之前 early return 会让 hook 序号错位 —— 那是 React 的硬错误）。
     */
    function WeChatBotSection(props) {
      var embedded = !!(props && props.embedded);

      // 🎨 主题：必须是**第一个** hook（与 RemoteControlSection 同款）—— 根节点的 data-dru-theme
      // 决定整套 --dru-* 令牌走深色还是亮色；放在其它 hook 之前可保证 hook 序号稳定。
      var theme = useSyncExternalStore(themeSubscribe, themeGet);

      var stArr = useState(null); var wx = stArr[0]; var setWx = stArr[1];              // /wechat/status 的脱敏字段
      var loadArr = useState(true); var loading = loadArr[0]; var setLoading = loadArr[1];
      var failArr = useState(null); var fail = failArr[0]; var setFail = failArr[1];    // {code,text} 代理失败
      var bindArr = useState(null); var bind = bindArr[0]; var setBind = bindArr[1];    // {svg,url,message} 正在绑定
      var phaseArr = useState(""); var phase = phaseArr[0]; var setPhase = phaseArr[1]; // wait|scaned|need_verifycode|…
      var askArr = useState(false); var askCode = askArr[0]; var setAskCode = askArr[1]; // 是否弹配对码输入
      var codeArr = useState(""); var verifyCode = codeArr[0]; var setVerifyCode = codeArr[1];
      var pauseArr = useState(false); var pollPaused = pauseArr[0]; var setPollPaused = pauseArr[1];
      var busyArr = useState(""); var busy = busyArr[0]; var setBusy = busyArr[1];
      var msgArr = useState(null); var message = msgArr[0]; var setMessage = msgArr[1]; // {kind,text}
      var okArr = useState(false); var confirmUnbind = okArr[0]; var setConfirmUnbind = okArr[1];
      var tickArr = useState(0); var tick = tickArr[0]; var setTick = tickArr[1];       // 递增即重新拉状态

      var refresh = useCallback(function () { setTick(function (n) { return n + 1; }); }, []);

      // 拉状态：读不到就**如实报错**（含 code），绝不无限转圈 —— 控制面缺失/版本旧是必然会遇到的情况。
      useEffect(function () {
        var alive = true;
        setLoading(true);
        api(WECHAT_STATUS_PATH).then(function (b) {
          if (!alive) return;
          setWx(b && typeof b === "object" ? b : {});
          setFail(null);
        }).catch(function (e) {
          if (!alive) return;
          setWx(null);
          setFail(wechatErrOf(e));
        }).finally(function () { if (alive) setLoading(false); });
        return function () { alive = false; };
      }, [tick]);

      // 绑定状态刷新：面板开着时每 30s 重读一次（健康提示/冷却剩余会随时间变），
      // 但**只在没有进行中的绑定**时做，免得和 1.5s 的绑定轮询叠在一起。
      useEffect(function () {
        if (bind) return undefined;
        var iv = setInterval(function () {
          if (typeof document !== "undefined" && document.hidden) return;
          setTick(function (n) { return n + 1; });
        }, 30_000);
        return function () { clearInterval(iv); };
      }, [bind]);

      /** 推进一步绑定状态机。终态/失败都会**停下轮询**，把结论交给用户。 */
      var pollOnce = useCallback(function () {
        return api("/dsh-remote/wechat/bind/poll", undefined, WECHAT_POLL_TIMEOUT_MS).then(function (r) {
          var next = r && r.state ? String(r.state) : "wait";
          setPhase(next);
          if (r && r.need_verify_code) setAskCode(true);
          if (next === "confirmed" || next === "already_bound") {
            setAskCode(false);
            setMessage({
              kind: "ok",
              text: next === "confirmed"
                ? "已绑定 ✅ 之后需要你拍板、任务报错或停下时会推到你的微信。"
                : "这个微信机器人以前绑过（无需重复绑定），现在就能用。"
            });
            setBind(null);
            setPhase("");
            setTick(function (n) { return n + 1; }); // 重读状态：拿 bot_id / 绑定时间
            return;
          }
          if (next === "failed" || next === "expired-giveup" || next === "verify-blocked" || next === "idle") {
            setAskCode(false);
            setPollPaused(true);
            setMessage({ kind: "err", text: (r && r.error) ? String(r.error) : wechatPhaseText(next) });
            return;
          }
          if (next === "expired" || next === "verify_code_blocked") {
            setAskCode(false);
            setPollPaused(true); // 二维码已被 bridge 换掉，继续轮询没意义
            setMessage({ kind: "warn", text: wechatPhaseText(next) + "点「刷新二维码」重新拿一张。" });
            return;
          }
          if (next === "need_verifycode") setAskCode(true);
          setMessage(null);
        }).catch(function (e) {
          // 代理层失败（后台服务没跑/密钥不匹配/超时…）：停轮询 + 原文照登，绝不无声空转。
          setPollPaused(true);
          setMessage({ kind: "err", text: wechatErrOf(e).text });
        });
      }, []);

      // ▶ 绑定轮询：一次**只有一个请求在飞**，两次之间隔 ~1.5s（bridge 那边是长轮询，
      //   并发调用会对同一个二维码重复打腾讯接口）。终态、暂停、卸载都会立刻停。
      useEffect(function () {
        if (!bind || pollPaused || WECHAT_POLL_STOP.indexOf(phase) >= 0) return undefined;
        var stopped = false;
        var timer = null;
        var schedule = function () {
          timer = setTimeout(function () {
            if (stopped) return;
            if (typeof document !== "undefined" && document.hidden) { schedule(); return; } // 后台标签页不空转
            pollOnce().then(function () { if (!stopped) schedule(); });
          }, WECHAT_POLL_INTERVAL_MS);
        };
        schedule();
        return function () { stopped = true; if (timer !== null) { clearTimeout(timer); timer = null; } };
      }, [bind, phase, pollPaused, pollOnce]);

      /** 开始/刷新绑定：向 bridge 取一张新二维码（旧会话会被 bridge 取消）。 */
      var startBind = useCallback(function () {
        setBusy("start"); setMessage(null); setFail(null); setAskCode(false);
        setVerifyCode(""); setPollPaused(false); setPhase("wait");
        return post("/dsh-remote/wechat/bind/start").then(function (r) {
          if (!r || r.ok === false) {
            setBind(null);
            setMessage({ kind: "err", text: (r && r.error) ? String(r.error) : "后台服务没有返回二维码，请稍后重试。" });
            return;
          }
          setBind({
            svg: String(r.qrcode_svg || ""),
            url: String(r.qrcode_url || ""),
            message: String(r.message || "")
          });
          setMessage({ kind: "ok", text: String(r.message || "请用手机微信扫描二维码完成绑定。") });
        }).catch(function (e) {
          setBind(null);
          setMessage({ kind: "err", text: wechatErrOf(e).text });
        }).finally(function () { setBusy(""); });
      }, []);

      /** 取消本次绑定：先停面板侧轮询，再通知 bridge（顺序反了会出现「点了取消还在轮询」）。 */
      var cancelBind = useCallback(function () {
        setBusy("cancel"); setPollPaused(true);
        return post("/dsh-remote/wechat/bind/cancel").then(function () {
          setBind(null); setPhase(""); setAskCode(false); setVerifyCode("");
          setMessage({ kind: "warn", text: "已取消这次连接，没有绑定任何微信机器人。" });
        }).catch(function (e) {
          // 面板侧照样停：否则用户会以为还在扫。但要如实说明 bridge 那边没确认。
          setBind(null); setPhase(""); setAskCode(false); setVerifyCode("");
          setMessage({ kind: "warn", text: "本页面已停止这次连接。后台服务的取消请求没成功：" + wechatErrOf(e).text });
        }).finally(function () { setBusy(""); });
      }, []);

      /** 提交手机微信上显示的数字配对码。 */
      var submitCode = useCallback(function () {
        var code = String(verifyCode || "").trim();
        if (!/^[0-9]{1,8}$/.test(code)) {
          setMessage({ kind: "err", text: "请输入手机微信上显示的数字配对码（1~8 位数字）。" });
          return;
        }
        setBusy("verify"); setMessage(null);
        return post("/dsh-remote/wechat/bind/verify", { code: code }).then(function () {
          setAskCode(false); setVerifyCode(""); setPollPaused(false);
          setMessage({ kind: "ok", text: "配对码已提交，正在等手机确认…" });
        }).catch(function (e) {
          setMessage({ kind: "err", text: wechatErrOf(e).text });
        }).finally(function () { setBusy(""); });
      }, [verifyCode]);

      /** 解绑（二次确认后才走到这里）：停轮询 → notifystop → 删凭据，全在 bridge 侧完成。 */
      var doUnbind = useCallback(function () {
        setBusy("unbind"); setMessage(null);
        return post("/dsh-remote/wechat/unbind").then(function (r) {
          setConfirmUnbind(false);
          var ne = r && r.notify_error ? String(r.notify_error) : "";
          setMessage({
            kind: "ok",
            text: "已解绑 ✅ 之后不会再向你推送微信通知与回执。" + (ne ? "（腾讯侧下线通知没送到：" + ne + "；不影响解绑结果）" : "")
          });
          setTick(function (n) { return n + 1; });
        }).catch(function (e) {
          setConfirmUnbind(false);
          setMessage({ kind: "err", text: wechatErrOf(e).text });
        }).finally(function () { setBusy(""); });
      }, []);

      var bound = !!(wx && wx.bound);
      var binding = !!bind;
      var expiredLike = phase === "expired" || phase === "verify_code_blocked";
      var canResume = pollPaused && WECHAT_POLL_STOP.indexOf(phase) < 0;
      var msgKind = message ? (message.kind === "ok" ? "ok" : message.kind === "warn" ? "warn" : "err") : "";
      var body = [];

      // ── 首屏「这功能是干什么用的」导览（用户约定：先讲清用途，它就是绑定的理由） ──────────
      // 位置：内嵌内容体的**最上面**，在「连接微信机器人」按钮之前（DOM 顺序也一样）——
      // 第一次进来的人先看懂用途，再决定要不要绑。紧凑小字，
      // 不会把连接按钮挤出首屏（见 .dru-wx-intro 的样式注释）。
      //
      // ★ 能力对照是**数据驱动**的，不再是写死的四行：
      //   · 判定来源 = `wx.caps`（微信通道**实际在用**的那一份，见 status()），
      //     所以"面板上写的"与"微信里强制的"不可能不一致（用户：话术与权限必须一致）；
      //   · 拿不到才退回本地面板镜像（旧版 bridge），两份由 wechat-bot-ui.test.mjs 锁死；
      //   · 免费用户会看到**锁定的会员项**（🔒）—— 这就是用户要的"对比展示付费多什么"。
      // 已绑定态同样保留：它是常驻的用途说明（不是一次性引导气泡），不占用任何按钮。
      var wxPlan = (wx && wx.plan) ? String(wx.plan) : "free";
      var wxIsPaid = wxPlan !== "free";
      // ★ 判据是「wx.caps 是不是数组」,**空数组也算权威**(与服务端/bridge 同一约定):
      //   通道下发 `caps: []` = 后台把这一档清空了(契约 §4.1)。若当成"没给"而回退本地面板镜像,
      //   面板就会展示出一个用户**实际没有**的能力清单 —— 展示与判定分叉,正是用户红线。
      var wxCaps = (wx && Array.isArray(wx.caps)) ? wx.caps : null;
      var wxHas = function (cap) {
        var list = wxCaps || (wxIsPaid ? WECHAT_PAID_CAPS : WECHAT_FREE_CAPS);
        return list.some(function (c) { return c === cap || cap.indexOf(c + ".") === 0; });
      };
      var capRows = [];
      // 状态还没读到时**不显示锁**：否则付费用户会先看到一排 🔒 再变成 ✅（闪一下很难看）
      if (wx) {
        WECHAT_CAP_LABELS.forEach(function (row, i) {
          var text = row.free || row.paid;
          if (!text) return;
          var ok = wxHas(row.cap);
          // ★ 锁定的说法要看**当前档位**：
          //   · 免费用户看到一个用不了的能力 → 「（会员）」是准确的（这正是升级理由）
          //   · 付费用户看到一个用不了的能力 → 那是**后台把他的这项关了**，
          //     再写「（会员）」就是对着会员说"这是会员功能"，纯属胡话。
          //     改成「（当前套餐不含）」，与后台配置保持一致（用户：话术与权限必须一致）。
          var lockNote = wxIsPaid ? "（当前套餐不含）" : "（会员）";
          capRows.push(h("div", { className: "dru-wx-intro-row", key: "cap" + i },
            (ok ? "✅ " : "🔒 ") + text + (ok ? "" : lockNote)));
        });
      } else {
        WECHAT_CAP_LABELS.forEach(function (row, i) {
          var text = row.free || row.paid;
          if (text) capRows.push(h("div", { className: "dru-wx-intro-row", key: "cap" + i }, "· " + text));
        });
      }
      // ★ 额度也必须是**通道实际在用的那一份**（`wx.limits`，来自服务端权益包）：
      //   写死镜像的话，后台把免费额度从 20 改成 5，面板仍会说"20 条" ——
      //   用户按面板的承诺去发，第 6 条就被拦，只会认为产品坏了。
      //   拿不到 `wx.limits`（旧版 bridge / 状态没读到）才退回本地面板镜像。
      var wxLimitMsgs = (wx && wx.limits && typeof wx.limits.messages_per_month === "number")
        ? Number(wx.limits.messages_per_month)
        : WECHAT_FREE_MSGS_PER_MONTH;
      // 不再按"是不是付费"决定显不显示：付费档也可能是有限额度（后台可配），
      // 一律「额度 > 0 就如实写出来，0 = 不限就不提」。
      // 用量同理：**没有这个字段就不说** —— 旧版 bridge 不上报用量，补一句
      // 「本月已用 0 条」等于替用户编了一个事实（他可能已经用掉 8 条）。
      var wxUsed = (wx && typeof wx.messages_used_this_month === "number")
        ? Number(wx.messages_used_this_month)
        : null;
      var quotaRow = (wxLimitMsgs > 0)
        ? h("div", { className: "dru-wx-intro-row" },
            "· 每月 " + wxLimitMsgs + " 条消息额度"
            + (wxUsed === null ? "" : "（本月已用 " + wxUsed + " 条）"))
        : null;
      var intro = h("div", { className: "dru-wx-intro", role: "note", "aria-label": "微信机器人通道能做什么" },
        h("div", { className: "dru-wx-intro-title" },
          wx ? (wxIsPaid ? "你现在能用的（会员）" : "你现在能用的（免费）") : "绑定后能做什么"),
        capRows,
        quotaRow
      );

      // ── 🧭 「这东西是干啥用的 + 两步怎么接」操作型引导（0.6.18）─────────────────────
      // 位置：**在 .dru-wx-intro 之上** —— 第一次进来的人先要知道"这功能解决什么问题、
      // 我要动手做哪两步"，然后才是"我能用哪些能力"的清单（intro 是清单，不是说明书）。
      //
      // 命令帮助**不另写一份**：真身是 clients/dsh-remote/wechat-channel.mjs 的 HELP_TEXT
      // （用户在微信里发 /help 收到的就是它）。浏览器半与 bridge 是两个 bundle，没有可用的
      // require 通道，所以这里放一份**镜像**（WECHAT_HELP_CMDS，见顶层注释），由测试逐条对账。
      //
      // ClawBot 三条说明是"第二步"的正文（用户约定：把这一步讲清楚，否则他不知道去哪儿找入口）：
      //   · 微信 ClawBot = 在微信里与 OpenClaw 收发消息；
      //   · 只接收 OpenClaw 在 24 小时内的回复；
      //   · 有「我的 ClawBot」与「连接新的 OpenClaw」两个入口。
      // 截图资源走**后台上传 + public-config**（与 community.qrcode 同一条路，零发版可换图），
      // 因此这里**不打包任何图片**；图片可缺省，缺省时整块引导照样完整可读。
      var wxGuideImg = String((wx && (wx.guide_image || wx.clawbot_image)) || "");
      var guide = h("div", { className: "dru-wx-guide", role: "note", "aria-label": "怎么连接微信机器人（两步）" },
        h("div", { className: "dru-wx-guide-title" }, "微信机器人是做什么的"),
        h("div", { className: "dru-wx-guide-note" },
          "它把「电脑上跑着的 DeepSeek Harness」接到你的微信里：任务跑完/报错/需要你拍板时，"
          + "它主动给你发一条微信；你在微信里回一个数字或一句话，就能放行、拒绝或继续交代任务 —— "
          + "不用打开电脑，也不用一直盯着屏幕。"),
        h("div", { className: "dru-wx-guide-step" },
          h("b", null, "第一步：绑定（就在下面）"),
          " 点下面的「连接微信机器人」，用手机微信扫一扫，扫码后手机上会出现一串数字配对码，回到这里填进去即可。"),
        h("div", { className: "dru-wx-guide-step" },
          h("b", null, "第二步：在微信里找到 ClawBot 并连上这台电脑"),
          " 微信 ClawBot 就是在微信里与 OpenClaw 收发消息的入口 —— 你在这条会话里发给它的消息，"
          + "会转给 OpenClaw 处理。注意它**只接收 OpenClaw 在 24 小时内的回复**（更早的过期，"
          + "需要你重新发一次）。入口有两个：「我的 ClawBot」（已有的机器人）与「连接新的 OpenClaw」"
          + "（第一次接入时用这个）。"),
        wxGuideImg ? h("img", { className: "dru-ann-img", src: wxGuideImg, alt: "微信 ClawBot 入口示意" }) : null,
        h("div", { className: "dru-wx-guide-step" },
          h("b", null, "在微信里能发这些指令"),
          "（也可以直接发一句话，等于说给当前任务）："),
        h("pre", { className: "dru-wx-guide-cmds" }, WECHAT_HELP_CMDS.join("\n"))
      );

      if (loading && !wx && !fail) {
        // 只在**第一次**读状态时转圈；失败或读到结果后立刻换成具体内容（不留永久 spinner）。
        body.push(h("div", { className: "dru-card" },
          h("div", { className: "dru-status-line" },
            h("span", { className: "dru-spin", "aria-hidden": "true" }),
            h("span", null, "正在读取本机微信通道状态…")
          )
        ));
      } else if (fail) {
        body.push(h("div", { className: "dru-card" },
          h("h3", null, "⚠️ 读不到本机微信通道"),
          h("div", { className: "dru-msg dru-msg-err" }, fail.text),
          fail.code ? h("div", { className: "dru-meta" }, "原因代码：" + fail.code) : null,
          h("div", { className: "dru-actions", style: { marginTop: 10 } },
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-primary",
              disabled: busy !== "",
              onClick: refresh
            }, busy !== "" ? "重试中…" : "重试")
          )
        ));
      } else if (binding) {
        body.push(h("div", { className: "dru-card" },
          h("h3", null, "扫码绑定"),
          h("div", { className: "dru-hint" }, "请用手机微信「扫一扫」扫描下面的二维码。扫码后手机上会显示一串数字配对码，回到这里填进去即可完成绑定。"),
          bind.svg
            ? h("img", { className: "dru-wx-qr", src: bind.svg, alt: "微信机器人绑定二维码", width: 200, height: 200 })
            : h("div", { className: "dru-msg dru-msg-warn" }, "后台服务没有返回可显示的二维码图片。点「刷新二维码」重新取一张。"),
          h("div", { className: "dru-wx-phase", role: "status", "aria-live": "polite" },
            h("span", { className: "dru-dot " + (phase === "scaned" || phase === "need_verifycode" ? "dru-dot-on" : "dru-dot-off"), "aria-hidden": "true" }),
            h("span", null, wechatPhaseText(phase))
          ),
          askCode
            ? h("div", { className: "dru-field", style: { marginTop: 12 } },
                h("label", { htmlFor: "dru-wx-verify-code" }, "手机微信上显示的数字配对码"),
                h("div", { className: "dru-wx-code" },
                  h("input", {
                    id: "dru-wx-verify-code",
                    className: "dru-input",
                    type: "text",
                    inputMode: "numeric",
                    autoComplete: "off",
                    maxLength: 8,
                    placeholder: "例如 123456",
                    value: verifyCode,
                    "aria-label": "手机微信上显示的数字配对码",
                    onChange: function (e) { setVerifyCode(String(e.target.value || "").replace(/[^0-9]/g, "")); }
                  }),
                  h("button", {
                    type: "button",
                    className: "dru-btn dru-btn-primary",
                    disabled: busy !== "" || !verifyCode,
                    onClick: submitCode
                  }, busy === "verify" ? "提交中…" : "提交配对码")
                )
              )
            : null,
          h("div", { className: "dru-actions", style: { marginTop: 10 } },
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-ghost",
              disabled: busy !== "",
              onClick: startBind
            }, busy === "start" ? "获取中…" : (expiredLike ? "刷新二维码" : "换一张二维码")),
            canResume
              ? h("button", {
                  type: "button",
                  className: "dru-btn dru-btn-ghost",
                  disabled: busy !== "",
                  onClick: function () { setPollPaused(false); setMessage({ kind: "ok", text: "继续等待扫码…" }); }
                }, "继续等待")
              : null,
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-danger",
              disabled: busy !== "",
              onClick: cancelBind
            }, busy === "cancel" ? "取消中…" : "取消连接")
          )
        ));
      } else if (bound) {
        // 规格 §9：**只有两态**。这一行是「已绑定 · 健康提示」，两种取值都明确带「已绑定」；
        // 健康只由「最近一次推送是否失败」决定，**不参与绑定状态**（通道没在跑等情形另起一行说明，不冒充第三种状态）。
        var healthy = !wx.last_error;
        // 🛑 推送静默（2026-10-29）：微信只在「你最近发过消息」的很短窗口内允许机器人主动发言，
        // 窗口外平台没有续期接口（契约 §2.4/§3.4）→ bridge 识别出令牌过期后会**暂停主动推送**
        // （不再每小时猛打 60 次），并把没送出去的通知留在待补发队列，等你下次说话再补。
        // 面板这里只做两件事：① 如实说明「为什么暂时收不到推送」；② 给出唯一一条恢复动作（回一句话）。
        // ⚠️ 它只是**提示**：不参与两态绑定判定，也不隐藏绑定/解绑按钮（规格 §9）。
        // 字段缺失（旧 bridge 没有这个键）= 没开启静默 → 一律不渲染，绝不能把 undefined 当成"已静默"。
        var pushPaused = wx.push_paused === true;
        // 待补发条数：新 bridge 下发 pending_outbox_count（契约 §3.7），旧 bridge 只有 pending_outbox。
        // 两个字段都在时**只认优先的那一个**，避免同一件事在卡片上提示两遍。
        var outboxCount = wechatCountOf(wx.pending_outbox_count, wechatCountOf(wx.pending_outbox, 0));
        body.push(h("div", { className: "dru-card" },
          h("h3", null, "已绑定"),
          h("div", { className: "dru-status-line" },
            h("span", { className: "dru-dot " + (healthy ? "dru-dot-on" : "dru-dot-off"), "aria-hidden": "true" }),
            h("span", null, healthy ? "已绑定 · 连接正常" : "已绑定 · 最近一次推送失败")
          ),
          h("div", { className: "dru-hint", style: { marginTop: 6 } },
            "上面的「连接正常 / 推送失败」只是**健康提示**，不改变绑定状态 —— 不需要为此重新扫码绑定。"),
          h("div", { className: "dru-meta" }, "机器人 ID：" + (wx.bot_id ? String(wx.bot_id) : "（后台服务未下发）")),
          h("div", { className: "dru-meta" }, "绑定时间：" + (wechatTimeText(wx.bound_at) || "（后台服务未下发）")),
          wechatTimeText(wx.connected_at) ? h("div", { className: "dru-meta" }, "最近上线：" + wechatTimeText(wx.connected_at)) : null,
          Number(wx.pending_replies) > 0 ? h("div", { className: "dru-meta" }, "等待你回复的通知：" + Number(wx.pending_replies) + " 条") : null,
          wx.last_error ? h("div", { className: "dru-msg dru-msg-warn", role: "status", "aria-live": "polite" }, "⚠️ 最近一次推送失败：" + String(wx.last_error)) : null,
          // 静默提示紧跟 last_error：两者是**两回事**（上面是单次发送失败，这里是"平台侧窗口关了"），
          // 但都只是健康提示。文案刻意给出可执行的恢复动作，避免用户以为要重新绑定。
          pushPaused
            ? h("div", { className: "dru-msg dru-msg-warn", role: "status", "aria-live": "polite" },
                "⚠️ 微信推送已静默：微信通道只在你最近发过消息后的一小段时间内允许机器人主动发消息。给机器人回任意一条消息即可恢复，未送达的通知会补发。")
            : null,
          // 静默期间给一个**简短**的待补发数字（详细说明已由上面的静默提示承担，不再重复一整段）。
          pushPaused && outboxCount > 0
            ? h("div", { className: "dru-meta" }, "待补发 " + outboxCount + " 条：你回任意一条消息后会一起补给你。")
            : null,
          Number(wx.cooldown_ms) > 0
            ? h("div", { className: "dru-msg dru-msg-warn" }, [
                "⏳ 微信侧会话超时，后台已按官方做法退避（还剩 " + wechatCooldownText(wx.cooldown_ms) + "）。",
                h("br"),
                h("b", null, "这段时间里机器人不工作：你发消息它不会回，任务通知也不会推。"),
                h("br"),
                "想马上恢复：先「解绑」再重新「连接微信机器人」（换绑会拿到新凭据，冷却会立即清掉）；或者等倒计时走完。",
                h("br"),
                "绑定状态本身没问题，不用管它 —— 只是暂时不能聊。"
              ])
            : null,
          !wx.channel_running
            ? h("div", { className: "dru-msg dru-msg-warn" }, "提示：后台服务的微信通道当前没有在运行（绑定状态不受影响）。到「📱 远程访问」面板重启后台服务后会自动恢复。")
            : null,
          // ── 事件订阅 / 推送健康（2026-09-25 故障加的）────────────────────────────
          // 那次「任务跑完一条推送都没收到、日志里也没有任何报错」的两个可用信号：
          //   ① 待补发队列非空 = 平台侧刚才发不出去（现在会补发，但要如实告诉用户）；
          //   ② 事件订阅没就绪 / 最近有订阅异常 = 任务通知根本不会来（"没收到推送"的另一种成因，
          //      以前完全没有界面入口，只能翻日志）。
          // 只在**真有问题**时才显示，正常时不占地方。
          wx.events_running && wx.events_state && wx.events_state !== "ready"
            ? h("div", { className: "dru-msg dru-msg-warn" },
                "提示：任务事件订阅未就绪（状态 " + String(wx.events_state) + "），这段时间任务跑完可能不会推给你。稍候会自动重连；持续如此请到「📱 远程访问」重启后台服务。")
            : null,
          // 静默态下这条长文案与上面的「静默提示 + 待补发 N 条」重复，故只在**未静默**时显示：
          // 条数统一走 outboxCount（新 bridge 用 pending_outbox_count，旧 bridge 回落 pending_outbox）。
          !pushPaused && outboxCount > 0
            ? h("div", { className: "dru-msg dru-msg-warn" },
                "有 " + outboxCount + " 条通知刚才没能发出去（微信侧发送失败），已排在待补发队列里 —— 你下次在微信里任意发一句话，就会自动补给你。")
            : null,
          wx.last_fault && wx.last_fault.code
            ? h("div", { className: "dru-hint" },
                "最近一次事件订阅异常：" + String(wx.last_fault.code)
                + "（" + String(wx.last_fault.message || "").slice(0, 80) + "）"
                + (wx.last_fault.at ? " · " + new Date(Number(wx.last_fault.at)).toLocaleString("zh-CN") : ""))
            : null,
          wx.disabled
            ? h("div", { className: "dru-msg dru-msg-warn" }, "提示：微信通道已按配置关闭（环境变量 DSH_WECHAT=0）。凭据仍在，重新开启后会继续推送。")
            : null,
          confirmUnbind
            ? h("div", { className: "dru-hint", style: { marginTop: 10 } },
                "解绑后：所有微信通知与回执都会**立即停止**，需要重新扫码才能恢复。确定要解绑吗？")
            : null,
          h("div", { className: "dru-actions", style: { marginTop: 10 } },
            confirmUnbind
              ? [
                  h("button", {
                    key: "unbind-yes",
                    type: "button",
                    className: "dru-btn dru-btn-danger",
                    disabled: busy !== "",
                    onClick: doUnbind
                  }, busy === "unbind" ? "解绑中…" : "确认解绑"),
                  h("button", {
                    key: "unbind-no",
                    type: "button",
                    className: "dru-btn dru-btn-ghost",
                    disabled: busy !== "",
                    onClick: function () { setConfirmUnbind(false); setMessage(null); }
                  }, "先不解绑")
                ]
              : h("button", {
                  type: "button",
                  className: "dru-btn dru-btn-ghost",
                  disabled: busy !== "",
                  onClick: function () { setConfirmUnbind(true); setMessage(null); }
                }, "解绑"),
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-ghost",
              disabled: busy !== "",
              onClick: refresh
            }, "刷新状态")
          )
        ));
      } else {
        body.push(h("div", { className: "dru-card" },
          h("h3", null, "未绑定"),
          // 怎么绑（**文字**先行）：动效只是多余的强调，状态与操作从不靠动效单独表达。
          // 装饰小圆点（纯装饰 → aria-hidden）与主按钮同步做很慢的呼吸，prefers-reduced-motion 下全部关掉。
          h("div", { className: "dru-wx-cta" },
            h("span", { className: "dru-wx-attn-dot", "aria-hidden": "true" }),
            h("span", null, "还没连接：点下面的「连接微信机器人」，用手机微信扫一扫即可完成绑定。")
          ),
          h("div", { className: "dru-hint" }, "连接一个微信机器人后，DSH 会在这些时刻给你发一条微信：需要你放行的工具调用、agent 的提问与「计划待批」、任务报错、任务停下。"),
          h("div", { className: "dru-hint", style: { marginTop: 6 } }, "消息里带编号选项，**回一个数字**就能放行 / 拒绝 / 选择 —— 不用打开电脑。"),
          h("div", { className: "dru-hint", style: { marginTop: 6 } }, "消息只经腾讯官方通道往返你这台电脑，面板里永远不会显示机器人的令牌；随时可以在这里解绑。"),
          h("div", { className: "dru-actions", style: { marginTop: 10 } },
            h("button", {
              type: "button",
              // 未绑定 + 空闲时才呼吸：这份动效的作用就是把人引到「连接」上；
              // 一点下去（busy）立刻停，绑定成功后这个按钮本身就不再渲染（已绑定态走状态卡）。
              className: "dru-btn dru-btn-primary" + (busy === "" ? " dru-wx-attn" : ""),
              disabled: busy !== "",
              onClick: startBind
            }, busy === "start" ? "正在获取二维码…" : "连接微信机器人"),
            h("button", {
              type: "button",
              className: "dru-btn dru-btn-ghost",
              disabled: busy !== "",
              onClick: refresh
            }, "刷新状态")
          )
        ));
      }

      // 状态变化的播报位（无障碍：读屏软件靠 aria-live 感知，不依赖颜色）。两态共用同一个节点。
      var liveMsg = h("div", { className: "dru-msg" + (msgKind ? " dru-msg-" + msgKind : ""), role: "status", "aria-live": "polite" },
        message ? message.text : "");
      var bodyNode = h("div", { className: "dru-settings-body" }, body);

      // 内嵌态（「微信机器人通道」tab）：**省掉**外层 .dru-settings-section 壳与标题行 ——
      // 外层已经有 RemoteControlSection 的 .dru-settings-section（带 data-dru-theme/令牌），
      // 再嵌一层就是 settings-section 套娃（双内边距 + 嵌套 region），而 tab 的文字标签已经
      // 给出可访问名字。壳与标题行只是**装饰性**的栏目头，内容体/按钮一个不改。
      // 导览（intro）永远排在最前面 → 在「连接」按钮之前（DOM 顺序亦然），未绑定时先讲用途。
      if (embedded) {
        return h("div", { className: "dru-wx-embed", role: "region", "aria-label": "微信机器人通道", "data-dru-theme": theme },
          guide,
          intro,
          bodyNode,
          liveMsg
        );
      }
      // 独立态（仍被保留：组件可单独挂在别的槽里，两态的 hooks 完全一致，见上面的签名注释）
      return h("div", { className: "dru-settings-section", role: "region", "aria-label": "微信机器人", "data-dru-theme": theme },
        h("div", { className: "dru-settings-head" },
          h("span", { className: "dru-settings-icon", "aria-hidden": "true" }, "🤖"),
          h("div", null,
            h("h2", { className: "dru-settings-title" }, "微信机器人"),
            h("div", { className: "dru-settings-sub" }, "把关键节点推到微信，并让你在微信里回一个数字就完成放行 / 拒绝 / 选择。")
          )
        ),
        guide,
        intro,
        bodyNode,
        liveMsg
      );
    }

    // ── 插件入口 ─────────────────────────────────────────────────────────────
    var inject = ["slots"];
    function apply(ctx) {
      // 面板入口迁移：从侧边栏（sidebar.footer.action）移入「设置」页官方扩展点
      // settings.section（列表槽，由 ui-settings-general 在 sidebar.settings 下声明）。
      // order 30 > Agent 预设(20)，栏目落在「Agent 预设」下方；label 即栏目名（📱 远程访问）。
      // 【0.6.11】本插件在这个槽里**只有一个栏目**（📱 远程访问）：🤖 微信机器人原先以 order 31
      // 注册成第二个栏目，用户约定「不要给它单独弄一个菜单，直接放到面板里面」→ 已改成面板里的
      // 通道弹层里的微信步骤（renderWechatStep）。不要再往这个槽里加第二个 register。
      /* 📱 侧栏底部的快捷入口 —— 官方列表槽 `sidebar.footer.action`（2026-10-10 三修）。
         这个槽由 `@deepseek-ai/dsh-client-ui-sidebar` 声明，渲染在侧栏底部的 footerActions 里
         （在「设置」那一行的上方、与「意见反馈/登录/更多」同属底部区域）。0.1.x 与 0.2 都有该槽，
         0.2 实测此槽当前为空 —— 正合用户"就要放那个位置"的要求，而且不用我们再猜任何 DOM。
         order 60：排在该槽内既有条目之后（宿主自己的条目不带 order，按注册序在前）。
         老宿主若没有这个槽，`inject` 会静默不生效（不会抛）——面板内的 settings.section 入口仍在。 */
      try {
        ctx.slots.inject("sidebar.footer.action", function () {
          return ctx.slots.register({
            name: "sidebar.footer.action",
            id: "dsh-remote-nav",
            order: 60,
            label: function () { return "远程访问"; }
          }, RemoteNavEntry);
        });
      } catch (eFootSlot) { /* 老宿主没有这个槽：忽略，面板入口仍然可用 */ }
      ctx.slots.inject("settings.section", function () {
        var d1 = ctx.slots.register({
          name: "settings.section",
          id: "dsh-remote",
          order: 30,
          label: function () { return "📱 远程访问"; }
        }, RemoteControlSection);
        return function () {
          if (typeof d1 === "function") d1();
        };
      });
      ctx.slots.inject("shell.overlay", function () {
        return ctx.slots.register({ name: "shell.overlay", id: "dsh-feedback-popup", order: 90 }, FeedbackPopup);
      });
      // 📣 公告弹窗 = shell.overlay 的**第二个**槽位（与反馈弹窗并列）。
      // order 91 > 90：两个弹窗万一同时出现，公告排在反馈**之后**（后注册的在上层）——
      // 公告是运营信息、反馈是用户自己的评价流程，不该被压在下面。
      // ⚠️ 老 DSH 本体没有 shell.overlay 时 ctx.slots.inject 对不存在的槽位**不会抛**
      //    （ui-renderer 的注入表行为），所以这里不需要额外探测；面板与徽标照常工作，只是不弹窗。
      try {
        ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register({ name: "shell.overlay", id: "dsh-announcement-popup", order: 91 }, AnnouncementPopup);
        });
      } catch (e) {
        // 🔴 客户端插件抛异常 = 整个 web app 起不来（壳里的 assertEntriesActive 会 throw）。
        //    公告是锦上添花，**没有任何资格**把门关上 —— 任何异常都只是"这次没有弹窗"。
      }

      // 📱 独立「远程访问」弹层（入口点击用；见 RemoteStandaloneOverlay 注释）
      try {
        ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register({ name: "shell.overlay", id: "dsh-remote-standalone", order: 95 }, RemoteStandaloneOverlay);
        });
      } catch (eStand) { /* 老宿主没有 shell.overlay：入口会在 150ms 后回退到官方设置栏目链路 */ }

      // 📣 公告：每次页面加载**只拉一次**（sessionStorage 一次性标记，见 annPullOnce）。
      //    放在 apply() 里是刻意的：apply 跑在 app mount **之前**，所以这里**绝不能碰产品 DOM**
      //    （那时还没有），只做数据拉取；UI 全部交给上面那个槽位与面板卡片。
      //    整段 try/catch：拉公告失败绝不能让插件装载失败。
      try {
        // 侧栏徽标的 DOM 订阅者（非 React）：store 一变就重画徽标。
        // 即便入口按钮此刻还没注入（官方「设置」按钮尚未出现），订阅本身也是零成本的 ——
        // RemoteNavEntry 挂上按钮时会主动画一次。
        annSubscribe(annRenderNavBadge);
        annPullOnce();
      } catch (e) { /* 静默降级：不显示公告入口/徽标，页面照常 */ }

      // 首次安装引导小红点（localStorage dsh-remote-seen-dot；点击后不再显示）
      dotWatch();
      // 侧栏「远程访问」快捷入口（2026-09 恢复注入：与官方「设置」按钮共存不遮挡）
      navEnsureStart();
      // 🎨 主题：**不在这里**建 observer —— 观察器只在真有订阅者时才创建
      // （面板/弹窗挂载 → themeSubscribe；侧栏入口挂上 → RemoteNavEntry）。
      // 这样「没有任何东西需要跟随主题」时不会白留一个 MutationObserver，
      // 也避免与本插件已有的红点观察器互相干扰。

      // 满意度弹窗已停用（不再调度）；组件与调度代码保留，便于日后恢复。
      var FB_POPUP_RETIRED = true;
      if (FB_POPUP_RETIRED) return; // 改回 false 即恢复原行为

      // 满意度弹窗调度：首次观察到 bridge 运行（即“安装完成并体验”）后约 10 分钟弹出；
      // 每 60 秒复查一次，避免 dsh web 启动晚于到点时间。
      // 弹窗状态按「账号/设备」分作用域(见 fbPopScope);旧版无后缀键视为已完成并迁移,不再打扰老用户。
      var legacyPopState = null;
      try { legacyPopState = JSON.parse(localStorage.getItem(FB_POPUP_KEY) || "null"); } catch (e) { legacyPopState = null; }
      try { localStorage.removeItem(FB_POPUP_KEY); } catch (e) {}
      api("/dsh-remote/status").then(function (body) {
        if (body && body.config) setFbPopScope(body.config.phone || body.config.deviceId || "anon");
        if (legacyPopState && legacyPopState.state === "done") fbSavePopState({ state: "done", firstSeen: legacyPopState.firstSeen || Date.now(), nextAt: 0 });
        if (body && body.service && body.service.running) {
          fbEnsureFirstSeen();
          fbMaybeOpenPopup();
        }
      }).catch(function () {});
      var popupTimer = setInterval(function () {
        var s = fbPopState();
        if (!s || s.state !== "pending") { clearInterval(popupTimer); return; }
        if (!fbFirstSeenAt) {
          api("/dsh-remote/status").then(function (body) {
            if (body && body.config) setFbPopScope(body.config.phone || body.config.deviceId || "anon");
            if (body && body.service && body.service.running) {
              fbEnsureFirstSeen();
              fbMaybeOpenPopup();
            }
          }).catch(function () {});
          return;
        }
        fbMaybeOpenPopup();
      }, 60 * 1000);
    }

    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});

# dsh-remote-web 团队开发与 AI 接力

接手一项任务时，先在 [Gitee](https://gitee.com/missby/dsh-relay) 找到对应的 Issue 或 PR，确认负责人、基准提交、可改目录和验收条件。仓库里有两个对外发布的 npm 包，修改前先判断用户从插件市场还是命令行安装。

## 第一次拉代码

建议用 Node.js 24、npm 和 Bash，在路径不含空格的目录操作。根包要求 Node.js 20 及以上，自建路由要求 22.13.0 及以上。以下命令按[发布工作流](../.github/workflows/publish-npm.yml)安装锁定依赖，单元测试无需安装桌面宿主。

```bash
git clone -o gitee git@gitee.com:missby/dsh-relay.git dsh-relay-open
cd dsh-relay-open
git remote -v
git status -sb
git rev-parse HEAD
node --version
npm ci --legacy-peer-deps --ignore-scripts --replace-registry-host=always --no-audit --no-fund
npm run check
npm run test:router
```

已有工作区先读 [AGENTS.md](../AGENTS.md)，检查未提交改动和 `git remote get-url --push gitee`。旧克隆的 `origin` 可能指向 GitHub。若缺少 `gitee`，先核实项目地址，再执行 `git remote add gitee git@gitee.com:missby/dsh-relay.git`。手头有别人的改动时另建工作树，保留原现场。

## 按问题找入口

手机通过 `/_devices` 选设备，经 `/remote/<deviceId>/` 访问自建路由。电脑上的桥主动连接 `/_bridge`，将请求转给本机 DSH。桌面插件面板通过 `/dsh-remote/*` 控制本机桥。先分清问题出在设备选择、隧道转发还是桌面设置。

| 用户遇到的情况 | 先读源码 | 优先验证 |
| --- | --- | --- |
| 设置面板打不开、连接提示不对 | [浏览器面板](../packages/dsh-remote-web/lib/client.js) 和 [插件本机路由](../packages/dsh-remote-web/lib/index.js)，对照 `GET /dsh-remote/bridge-status` 的返回字段和显示逻辑 | `npm run test:plugin`，关注激活、切换账号和连接失败后的恢复 |
| 命令行安装、插件升级或补装失败 | [根安装器](../dsh-setup.mjs)、[运行时打包](../scripts/bundle-runtime.mjs)、插件的 `lib/self-update.js` | `npm run test:plugin` 和 `npm run test:bridge`，同时验证全新安装和旧版本升级 |
| 设备在线但访问失败、桌面重启后失联 | [桥入口](../clients/dsh-remote/dsh-bridge.mjs)、[宿主发现](../clients/dsh-remote/upstream-discovery.mjs) | `npm run test:bridge`，关注 `tunnel-auth`、`bridge-upstream-refresh` 和断线重连 |
| 已进入电脑页面，手机触控或显示异常 | [手机页面适配](../clients/dsh-remote/mobile-adapter.mjs)，留意注入脚本的模板字符串 | `npm run test:bridge`，关注对应的 `mobile-adapter-*` 用例 |
| 自建环境登录、设备列表或代理异常 | [自建手机入口](../clients/dsh-web/native.html)、[路由服务](../packages/relay-router/src/index.mjs)、[自建说明](self-hosting.md) | `npm run test:router`，关注会话失效、设备隔离和流式响应 |

例如，若用户反馈“换电脑后仍显示上台设备在线”，先在测试里切换设备并模拟上一轮请求延迟返回。对照面板收到的设备标识与路由返回值，确认旧响应无法覆盖新选择，再跑相关套件。给下位成员留下复现步骤和新增用例名。

## 安全验证

- 从仓库根目录运行 npm 脚本。脚本清空 `DSH_PROFILE_DIR` 并注入 [fetch 网络保护](../scripts/test-net-guard.cjs)。直接执行单个 `node --test` 会绕过这些设置。新增 mock 和演示服务只监听 `127.0.0.1`，使用临时目录和假账号。原生 HTTP、WebSocket 也要显式指定本地目标。
- 插件和桥的测试按文件串行执行。路由测试在[根包脚本](../package.json)里逐一列出，新增文件要加入 `test:router`。合并前运行 `npm run check && npm test`。Linux 上复现工作流时使用 `DSH_RELAY_PLATFORM=darwin npm test`，另行记录实际平台验证结果。
- 需要检查安装包时，先运行 `node scripts/bundle-runtime.mjs`，再运行 `node scripts/bundle-runtime.mjs --check`。生成的 `packages/dsh-remote-web/runtime/` 包含安装器、桥和 `node_modules/ws`，请改源文件并重新生成，保持产物在 Git 之外。
- 要对照本机已安装版本，先生成运行时，再用 `npm run sync:local -- --dry-run` 查看差异。预览会跳过打包。实际同步会写入宿主配置目录中的插件文件，默认还会重启桥。仅在获准的测试机上、完全退出桌面应用后执行。禁止改写真实 profile 的 `cordis.patch.yml`，不要强制覆盖运行中的插件。

## 交给下一位成员

有仓库写权限时，从最新 `gitee/main` 建 `codex/<issue>-<slug>` 分支。以下以任务 123 为例。接续已有 PR 时，先核对其来源分支与提交，再从该分支接手。外部贡献者按[贡献说明](../CONTRIBUTING.md)使用自己的 Gitee fork。

```bash
git fetch gitee
git switch --no-track -c codex/123-device-status gitee/main
# 开发并完成测试后，按文件选择本次改动
git add -p
git diff --cached --check
git diff --cached --stat
# 新文件需另用 git add 指定路径，复核暂存内容后提交
git diff --cached
git commit -m "fix: 切换设备后显示当前连接状态"
git remote -v
git push -u gitee HEAD
git rev-parse HEAD
git ls-remote gitee refs/heads/codex/123-device-status
```

核对最后两条命令的提交号一致，在 Gitee 发起目标为 `main` 的 PR。PR 中记录用户可见变化、复现步骤、改动范围、验证命令和结果、未测平台、兼容风险及回退办法。公开内容移除真实账号、令牌、访问链接、设备标识、配置文件和原始日志。安全问题按 [SECURITY.md](../SECURITY.md) 处理。

将以下内容补全后交给下一位成员或 AI。

```text
任务和验收条件：
Gitee Issue / PR、来源分支、已推送的完整 SHA：
允许修改的目录、其他成员负责的部分：
已验证的行为和命令、失败或未测项目：
下一步从哪个文件、哪条用例开始：
先读 AGENTS.md、docs/development.md，核对远端、工作树、SHA 和差异。
保留他人改动。只做约定任务，完成后汇报变更、测试证据和未决事项。
未经明确授权，不写入真实宿主、不推 GitHub、不打标签、不发布。
```

## 准备新版本

1. 发布负责人同步根 `package.json` 的 `@mrrisega/dsh-remote`、插件 `packages/dsh-remote-web/package.json` 的 `dsh-remote-web` 和 `package-lock.json` 中的对应版本。面板从插件包读取 `PLUGIN_VERSION`。保留旧名迁移逻辑，已退役的 `dsh-remote-ui` 无需发包。
2. [CHANGELOG](../CHANGELOG.md) 只写用户能感知的变化。核验两种安装入口、旧版本升级、重连和会话保持。先打插件包以生成运行时，再打根包，确认两个包都带有安装器、桥和 `ws`。
3. Gitee 合并后单独记录待发 SHA。同步 GitHub 和发布分别需要明确授权。按[发布规范](release-and-market.md)核对目标提交、两个 npm 包各自的可信发布配置和演练结果。发布后核验双包版本、渠道、完整性，正式版另验插件市场的 `dsh-remote-web.tgz`。在 PR 中分开记录代码合并、npm 发布和市场可安装状态。

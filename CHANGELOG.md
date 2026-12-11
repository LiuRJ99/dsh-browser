## 0.1.19-dev.1 — 2026-12-11

扩展支持连接不依赖 DSH 的浏览器桥宿主：

- 设置新增 Host 选择：DSH（自动发现 43189）、Claude Code MCP（127.0.0.1:43190）或自定义地址。
- 设置页每次打开都重新读取已保存的配置，所有修改只在点击「保存并连接」后生效。
- 「侧栏关闭时也保持桥连接」默认关闭；开启后空白地址会按 5 秒至 60 秒退避重新发现宿主。
- 宿主未声明 DSH Gateway 时，面板进入 Claude Code 模式，隐藏会话与聊天界面，保留审批、设置和标签页绑定；首次收到 host-unavailable 时自动切换。
- 扩展显示名改为 Agent Browser Assistant / Agent 浏览器助手 / Agent 瀏覽器助手，图标更新为 Twemoji 机器人。
- `BridgeCaps` 新增可选 `gateway` 字段；未声明时仍按兼容 DSH 处理。

## 0.1.18-dev.1 — 2026-12-11

从上游 0.1.6/0.1.7 采纳纯样式与交互改进，未引入行为变化：

- 新对话顶部新增一寸「Star it on GitHub」提示条（中英文）。
- 空状态鲸鱼可交互：悬停或点击随机播放转圈/跳跃/摆动/抖动，尊重 `prefers-reduced-motion`。
- 统一弹窗视觉：会话选择器与审批弹窗使用新的阴影与圆角令牌，并加轻微淡入；减少动效时关闭。
- 设置卡片去掉投影、更新卡片改为平面样式，审批弹窗去掉顶部条纹装饰。

保留原有的空状态标题/说明与「Give me an overview」按钮，未采纳上游删除这些入口的改动。

## 0.1.17-dev.1 — 2026-11-23

- Chrome 按主任务建立默认折叠的标签组。主 agent 与子 agent 同组，各自控制自己的页面。
- 组名使用主会话标题。DS Bot 私聊显示 Bot 名称，旧 Bridge 的标题投影也可用于更新已有编号组。
- 后台开页和恢复会话保留当前前台页面。Chrome 已加载的新页使用最新标签信息绑定。

## 0.1.15-dev.1 — 2026-10-18

Pass the Connection-owned Peer through Gateway calls, streams and forwarded-event replies on DSH 0.2.1-rc.1. Retain token authentication, session tab isolation, capability gates and approvals. Make legacy invariant registration optional and align the standalone runtime and extension release metadata.

# Changelog

本仓库的变更记录。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.8] - 2026-09-18

### Fixed

- **弹窗控件识别**：在元素清单容量受限时优先保留已打开弹窗中的控件，避免页面背景元素挤出当前可操作项。
- **关闭态判断**：过滤被 HTML 或 SVG 祖先透明度隐藏的弹窗，避免已关闭控件占用清单容量。

## [0.1.7] - 2026-09-15

### Fixed

- **富文本编辑器输入**：通过浏览器原生编辑管线写入 contenteditable，并在 disabled contenteditable 边界停止向上查找，避免命中错误编辑宿主。
- **桥重启后的会话恢复**：重新连接后等待新鲜 resume hint，避免沿用旧桥实例的恢复状态。
- **依赖安全更新**：更新 sharp 与 Vitest，消除已知依赖漏洞。

## [0.1.6] - 2026-09-11

### Added

- **标签页亲和支持「保持并不再询问」与重新询问（G5）**：`TabAffinityDecision` 扩充 `keep-always` 与 `ask-again`，状态暴露 `pinned`。显式 pin 状态优先于全局 `autoFollowActiveTab`。面板增加「留在原页面并不再询问」与「切换标签页时重新询问」中英文文案。
- **DSH Web 桥地址设置与运行时配置（G10）**：设置面板增加独立卡片显示与配置 Bridge WebSocket URL，支持复制与运行时热更新。
- **运行时端到端冒烟测试（G3）**：新增 `scripts/smoke-runtime.mjs` 真实冒烟（覆盖隔离 profile、token/WebSocket、session create/list/history、重启及 prepared projection）与 `scripts/check-runtime.mjs` 全域运行时断言。
- **GitHub Actions 运行时 CI（G3）**：新增 `.github/workflows/runtime.yml` 自动化 CI 工作流，使用全新 store 验证安装与全套测试链。

### Fixed

- **面板字号设置竞态修复（G4）**：面板初始异步 `loadUiScale()` 增加 `uiScaleChosenRef`，避免覆盖用户已主动调整的字号设置。
- **依赖确定性加固（G2）**：root `package.json` 补齐 30 项显式 pin，`pnpm-workspace.yaml` 配置 `autoInstallPeers: false`，杜绝依赖漂移。

## [0.1.5] - 2026-09-09

### Fixed

- **浏览器桥接内存溢出**：扩展连接时不再遍历并跟踪所有持久化 Session，避免冷 Session 被批量恢复为 live Agent，导致 dsh 宿主 Node 堆内存耗尽。
- **桥接回归覆盖**：新增真实 Loader/WebSocket 组合测试，确保扩展连接不会触发全量 `session/list` follow。
- **安装来源统一**：远程安装器和扩展更新检查改为使用 `LiuRJ99/dsh-browser` 仓库，避免安装到未包含修复的 upstream 版本。

## [0.1.4] - 2026-08-28

### Added

- **自动跟随当前标签页（autoFollowActiveTab）**：新增面板设置项，开启后切换标签页不再询问交接，浏览器操作自动跟随活动标签页；受控标签页关闭后，只要有活动标签页也会自动恢复绑定（`src/background/index.ts` 的 `automaticallyFollowActiveTab`、`src/background/tab-affinity.ts`、`src/panel/App.tsx`、`src/panel/strings.ts` 中英文文案）；配套测试 `tests/background-tab-affinity-auto-follow.spec.ts`、`tests/tab-affinity.spec.ts`。
- **DHS Desktop 固定端口自动发现**：桥地址自动探测列表新增 DSH Desktop 固定端口 `43189`（`8ae8b56 feat(extension): auto-discover DSH Desktop's fixed port 43189`，`src/panel/strings.ts` 中英文占位文案同步）。
- **`browser` 授权 skill**：bridge 插件在技能注册表存在时注册用户专属的 `browser` 授权 skill（`modelInvocable: false`，仅用户 `/browser` 手势可唤起，与 `dsh-tool-lazy-gate` 解锁信号配合），见 `packages/browser/bridge-browser/src/index.ts`。
- **工作期间可新建/切换会话**：面板在代理工作（working）状态下允许新建会话与切换会话，不再强制等待（`336a681 feat(panel): allow starting new session and switching sessions while agent is working`）；配套 `tests/panel-session-transition.spec.ts`。

### Changed

- **每会话标签页亲和（per-session tab affinity）**：后台为并发会话分别维护受控标签页映射并持久化，Worker 重启后恢复；审批取消仅作用于聚焦会话（`8a1604d`、`1570f47`、`0506e78`），`src/background/tab-affinity.ts`、`src/background/index.ts` 重构，配套 `tests/tab-affinity.spec.ts`、`tests/approval-coordinator.spec.ts`。
- **工具目标解析语义**：`resolveTarget` 对缺失会话的返回由 `lost` 调整为 `initial`，允许在解析阶段重新绑定（`src/background/tab-affinity.ts`）；工具调用前在 `autoFollowActiveTab` 开启时主动同步活动标签页（未提交工作区改动）。
- **面板设置项防挤压**：设置卡片不再被压缩（`c2c098e fix(panel): prevent settings cards from shrinking`、`86fb18d test(panel): guard settings section sizing`），`src/panel/styles.css` 与 `tests/panel-styles.spec.ts`。
- **授权契约加固**：桥接 `authorization.ts` 明确 moz-extension:// 起源不构成身份边界，非回环远端一律要求 bearer token（`src/background/authorization.ts`），配套 `tests/authorization.spec.ts`。
- **上传与工具通道**：`feat(browser): improve uploads and tab affinity` 合并后，桥接 `tools.ts` 新增上传/等待/表格/求值等 RPC 通道（`packages/browser/bridge-browser/src/tools.ts`），配套 `tests/tools.spec.ts`。

### Docs

- README（中英）同步自动跟随、端口自动发现与每会话亲和说明。

## [0.1.3] - 2026-08-23

### Added

- **Firefox 扩展支持**：新增 Firefox MV3 构建（`manifest.firefox.json`、`vite.shared.ts` 双目标输出 `dist/` 与 `dist-firefox/`，`scripts/build.mjs --firefox`），含 `browser_specific_settings`（Gecko ID、`strict_min_version: 140`）与数据收集权限声明（`browsingActivity` 等），并配套 Firefox 构建契约测试（`tests/firefox-build.spec.ts`）。
- **调试器工具（Chrome）**：新增 `browser_screenshot`、`browser_download_wait`、`browser_network_capture`、`browser_list_tabs` 四个后台工具（`src/background/debugger-tools.ts`），经 `chrome.debugger`（Page/Network 域）与 `chrome.downloads`、`chrome.tabs` 驱动受控标签页；manifest 增加 `debugger`、`downloads` 权限；配套 `tests/debugger-tools.spec.ts`。
- **点击文本工具**：内容脚本新增按可见文本定位元素的 `browser_click_text` 动作（`src/content/actions.ts`），覆盖未进入编号清单的元素；配套 `tests/new-browser-tools.spec.ts`。
- **桥接新工具**：bridge 插件新增 `browser_click_text`、`browser_wait_for`、`browser_get_table`、`browser_eval`、`browser_screenshot` 等工具的 RPC 通道，新增 `screenshotDir` 配置（默认写入 dsh home 的 `browser-screenshots/`，见 `src/index.ts`、`src/tools.ts`）；测试同步覆盖（`tests/tools.spec.ts`、`tests/index.spec.ts`）。

### Changed

- **面板会话与端口修复**：面板在会话启动失败时正确释放失败态（`fix(panel): release failed session transitions`）；后台端口重连不再中断进行中的调用（`fix(panel): reconnect background ports without dropping calls`）；相关回归测试 `tests/panel-session-transition.spec.ts`、`tests/panel-api.spec.ts`。
- **Firefox 认证契约加固**：`authorization.ts` 与桥接 `server.ts` 明确 moz-extension:// 起源因包含按安装生成的 UUID、不构成身份边界，非回环远端一律要求 bearer token；`tests/authorization.spec.ts`、`tests/server.spec.ts` 同步更新。
- **构建产物**：`dist/` 与 `dist-firefox/` 独立输出，manifest 与本地化、图标复制逻辑收敛至 `vite.shared.ts`。

### Docs

- README（中英）补充 Firefox 安全安装与构建流程说明（`72bac74 docs(firefox)`）。

## [0.1.2] - 2026-08-21

### Added

- 多模态对话支持：宿主声明图片能力时，侧栏可发送 PNG/JPEG/WebP/GIF 附件，并渲染会话中的持久图片附件（`feat/dsh-0.1.1-multimodal`）。
- 延迟创建的新会话只在宿主确实挂载附件服务时声明图片限制。

### Changed

- 版本号自 0.1.1 提升（root / bridge / extension manifest 同步）。

## [0.1.1] - 2026-08-21

### Added

- 首次发布：token 认证的 WebSocket 桥接插件（`@yuxianglin/dsh-bridge-browser`）与 Chrome MV3 侧栏扩展（dsh-browser-extension），提供文本化浏览器快照与受控标签页操作工具。

[0.1.8]: https://github.com/LiuRJ99/dsh-browser/releases/tag/v0.1.8
[0.1.7]: https://github.com/LiuRJ99/dsh-browser/releases/tag/v0.1.7
[0.1.6]: https://github.com/LiuRJ99/dsh-browser/releases/tag/v0.1.6
[0.1.5]: https://github.com/LiuRJ99/dsh-browser/releases/tag/v0.1.5
[0.1.3]: https://github.com/YuxiangLin/dsh-browser/releases/tag/v0.1.3
[0.1.2]: https://github.com/YuxiangLin/dsh-browser/releases/tag/v0.1.2
[0.1.1]: https://github.com/YuxiangLin/dsh-browser/releases/tag/v0.1.1

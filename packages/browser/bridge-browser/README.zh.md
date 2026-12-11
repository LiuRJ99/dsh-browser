# @yuxianglin/dsh-bridge-browser

[English](README.md) | 中文

dsh 的**浏览器操作桥**：在宿主 webserver 上挂载一个 **token 认证的 WebSocket 通道**（`/ext/bridge`），供 Chrome 扩展连接；通过 `/api` 同款 fetch handler 代理网关 RPC、按连接泵送会话事件，并注册**纯文本**的 `browser_*` 工具集——经扩展在真实浏览器中读取页面、点击元素、填写表单、滚动与导航，登录态保留。侧边栏是对话入口，工具才是产品本体。

**纯文本浏览器工具，多模态对话透传**：页面快照仍是结构化文本（标题、正文、带编号的交互清单、敏感值打码的表单字段），所有浏览器动作按稳定编号寻址。通用 RPC 通道也会透传 dsh 0.1.1 的图片消息和持久附件读取；延迟创建的新会话只在宿主确实挂载附件服务时声明图片限制。

## 配置

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `token` | `string` | 自动生成 | 固定 bearer token。缺省时首次启动生成，写入 `~/.dsh/ext-bridge-token`（0600）并打印在启动日志。 |
| `toolTimeoutMs` | `number` | 90000 | 单次工具调用预算，为扩展的 60 秒审批窗口预留时间。 |
| `snapshotMaxChars` | `number` | 32000 | 单次快照渲染字符上限，最小为 500（经 `hello.ok` caps 协商给扩展）。 |
| `maxInteractiveItems` | `number` | 60 | 单次快照交互清单条数上限。 |
| `sessionWorkspacePath` | `string` | `~/.dsh/browser-sessions` | 扩展创建的会话所用的专用 Host Workspace。插件会在首次调用未显式指定工作区的 `session.create` 时创建并幂等注册该目录；会话的 cwd 随之变为此路径，因此 GUI 会显示 `browser-sessions` 工作区分组。设为 `""` 可让会话继续显示在“未分组”中。 |
| `deferSessionCreate` | `boolean` | `true` | 会话只在第一条消息时才真正创建：`session.create` 先返回一个内存暂定 ID（不落库），历史读取为空，第一次 `session.prompt` 才创建真实会话（同一 ID、回放原始创建参数）。只打开面板不说话，会在会话库/GUI 里不留任何痕迹。 |
| `discoveryPort` | `number` | 43189 | 在稳定的回环端口发布当前桥地址，供使用 `--port 0` 的 Desktop 自动发现。`0` 关闭额外监听器。 |
| `screenshotDir` | `string` | `~/.dsh/browser-screenshots` | `browser_screenshot` 截图落盘目录。 |

工作区分组采用尽力而为方式。如果组合没有 workspace 域、目录创建失败，或 `workspace.create` 拒绝该路径，插件会记录一条警告，并在不注入工作区的情况下发送所有会话创建请求，因此浏览器聊天仍可使用。

### Desktop 端口发现

官方 DSH Desktop 使用 `--port 0` 启动 Web 服务，重启后桥端口可能变化。桥插件在 `http://127.0.0.1:43189/ext/bridge-config` 发布实际的 WebSocket 地址。在扩展设置中选择 **宿主 → DSH（自动发现 43189）** 并保存即可启用自动发现；开启 auto-connect 后，连接连续失败会重新发现当前地址。手填地址仍保持固定。

发现监听器只提供 `GET`/`HEAD /ext/bridge-config`，不返回 token，并随插件卸载关闭。WebSocket 认证和浏览器审批仍然生效。如果其他进程占用 `discoveryPort`，插件会告警并继续启动；可手填实际桥地址，或释放该端口。发现监听器不提供多个 Host 的选择界面。

## 使用

远程安装器会下载一个由脚本托管的 workspace，构建插件，并将它的官方 bundle 注册到本机 dsh 的 `web` profile。该方式无需 Git，也无需提前 clone：

```sh
curl -fsSL https://raw.githubusercontent.com/LiuRJ99/dsh-browser/refs/heads/main/scripts/install.sh | bash
cd ~/.dsh/dsh-browser && pnpm start
```

Windows 请改用 PowerShell 安装器：

```powershell
$s="$env:TEMP\dsh-install.ps1"; irm https://raw.githubusercontent.com/LiuRJ99/dsh-browser/refs/heads/main/scripts/install.ps1 -OutFile $s; powershell -NoProfile -ExecutionPolicy Bypass -File $s
cd $HOME\.dsh\dsh-browser; pnpm start
```

开发者也可以 clone 仓库，在 checkout 中依次运行 `./scripts/install.sh` 和 `pnpm start`。本地模式直接使用当前分支，不会下载或覆盖源码。两种安装模式都会注册同一个 profile bundle；构建工具只从选定的 workspace 解析，绝不读取父 checkout 或父目录的 `node_modules`。

npm 上最新的公开运行时也会加载已注册的 bundle：

```sh
npx @deepseek-ai/dsh web
```

安装器会把已解压扩展复制到 `~/.dsh/browser-extension` 并打开 `chrome://extensions`。在 Chrome 中加载这个稳定目录，然后使用侧边栏。扩展会自动发现回环连接，无需输入 token；非回环部署仍需要配置的 bearer token。

### 本地自动化控制

可信的本地进程可以通过 `POST /ext/browser-control` 请求已经连接的扩展执行受支持的浏览器工具。该接口只允许回环请求，并要求使用与扩展相同的 `~/.dsh/ext-bridge-token`；它会转发到 `BridgeServer.requestTool()`，不会创建第二个 WebSocket 连接，因此仍然保留扩展的受控标签页、审批、隐私和 content script 行为。

示例（token 只能在运行时读取，不要写入日志）：

```sh
curl -sS -X POST http://127.0.0.1:3080/ext/browser-control \\
  -H "Authorization: Bearer $(cat ~/.dsh/ext-bridge-token)" \\
  -H 'Content-Type: application/json' \\
  -d '{"name":"browser_snapshot","args":{}}'
```

该接口有意不开放二进制/本地文件工具（`browser_upload_file`、`browser_screenshot`、`browser_download_wait` 和 `browser_network_capture`）。有状态的调用仍然经过扩展审批策略。使用前请保持 DSH 侧栏/扩展 bridge 已连接。

## 安全模型

- 桥路径在 `/api` 信任栅栏**之外**（栅栏只罩 client-connection 注册的路由），因此自带 bearer token 认证：首帧必须是 `hello`（5 秒内），常量时间比对，失败即断开。
- `/api` 载体钉在回环上的方法（`settings.*`、`credentials.*`、`host.pickDirectory`、`host.openPath`）对非回环来源**即使 token 正确也拒绝**——对 `--host 0.0.0.0` 部署的纵深防御。
- 同一时刻仅一个活动连接，新认证连接顶替旧连接。
- 桥是 confused-deputy 边界而非通用认证层：不要把 `dsh web --host 0.0.0.0` 暴露在不信任的网络上。
- 抽取的页面文字会标记为模型的不可信输入。页面读取遵循扩展的询问/自动/关闭策略；普通状态变更工具和 `browser_eval` 统一经过按 origin 的侧栏信任，没有侧栏时失败关闭。历史前进/后退因目标未知使用当前会话级权限；绑定/跟随标签页沿用目标标签页的 origin 信任；`browser_close_tab` 始终重新确认。`browser_list_tabs` 只有在自动共享时免确认，每次询问会弹窗，关闭时阻断。

## 线协议

帧为按 `t` 判别的 JSON 对象，定义在 [`protocol.ts`](src/protocol.ts)，是通过 workspace 包的 `./src/*` export 与扩展共享的真源。构建后的包还会发布 `@yuxianglin/dsh-bridge-browser/protocol`，供外部消费方使用。

- 客户端 → 服务端：`hello`（认证+caps）、`rpc`（网关方法透传）、`respond`（按 RPC id 结算宿主交互）、`tool.result`、`pong`。
- 服务端 → 客户端：`hello.ok`（回显协商后的 caps）、`rpc.result`、`respond.result`（相关联的受理结果或错误）、`event`（网关事件信封，与 `/api/events.mux` 同形）、`tool.call`、`ping`、`error`。

每个 `respond` 同时携带全局唯一的传输 id 与宿主交互的 `rpcId`。扩展只把回执路由给发起操作的面板，并在超时、面板关闭或桥断线时拒绝尚未完成的响应。

## 工具

| 工具 | 用途 |
|---|---|
| `browser_snapshot` | 结构化文本快照（标题/URL/正文/清单/表单）；`delta: true` 只返回变化。 |
| `browser_click` / `browser_type` / `browser_press` | 按稳定编号操作清单元素。 |
| `browser_scroll` / `browser_navigate` / `browser_back` / `browser_forward` / `browser_reload` | 页面移动。 |
| `browser_get_text` / `browser_wait` | 读区域文本 / 稳定检测。 |
| `browser_screenshot` | 视口/整页截图（`chrome.debugger`），PNG 落盘后返回文件路径（模型不读图）。 |
| `browser_click_text` | 按可见文本/CSS 选择器点击元素，绕过编号清单（点 a11y 不可达元素）。 |
| `browser_wait_for` | 等待某 CSS 选择器出现或页面文本包含子串（导出数据生成/加载完成）。 |
| `browser_get_table` | 把 HTML 表格提取为 CSV 或 JSON（首行 th 作为表头）。 |
| `browser_eval` | 在顶层页面 DOM 执行一段 JS 并返回结果文本（兜底；沿用受信任 origin 策略）。 |
| `browser_download_wait` | 等待下载完成并返回本地文件路径。 |
| `browser_network_capture` | 抓取一段窗口内的 XHR/fetch 响应（可过滤 URL 子串），返回 JSON 行。 |
| `browser_list_tabs` | 列出所有标签页（id / 标题 / URL）；审批跟随页面共享模式。 |
| `browser_attach_tab` / `browser_follow_tab` | 绑定或跟随标签页；沿用目标标签页的 origin 信任。 |
| `browser_close_tab` | 关闭标签页；始终需要重新确认。 |

`browser_screenshot` / `browser_download_wait` / `browser_network_capture` / `browser_list_tabs`
在扩展 background 层执行，不经过 content script；前两者需要 manifest 的 `debugger` / `downloads` 权限。

## 模型体验

- **Token 影响**：一次 `browser_snapshot`（默认 32k 字符）对常见英文文本约为 8–10k token，具体取决于语言和分词器；delta 快照只需零头。系统提示段落引导模型按需快照而非囤积页面文本。
- **KV 缓存影响**：无（快照不做服务端缓存）。
- **延迟**：每次动作等待扩展在真实页面执行 + 稳定检测（通常 0.2–2s；导航最长 5s）。
- **失败模式**：`bridge-closed`（扩展未连接）、`timeout`、`no-active-tab`、`content-unavailable`（页面需刷新）、`action-failed`（编号过期——模型应重新快照）。

## 扩展点

- 工具集是消费面；seam 是桥接线（`protocol.ts`）。在 `ctx.tools` 注册新工具并经由桥分发即可，扩展的 content script 按动作名分发。
- 协商 caps（`hello.ok`）让插件无需共享配置文件即可向扩展下达快照预算。

## 已知限制与后续工作

- 仅一个活动扩展连接（第二个窗口顶替第一个）。
- 可访问的跨源 iframe 会进入快照，并通过稳定的 `(frame, index)` 地址执行操作；受保护或已销毁的 frame 会标记为不可访问，不影响整页快照。
- token 手动轮换（改 `~/.dsh/ext-bridge-token` 或配置 `token`），无过期。
- Playwright 驱动的扩展 e2e 会在缺少可用的 Chromium 可执行文件或构建完成的扩展包时自行跳过。
- 审批由扩展 service worker 强制执行，而不是依赖模型自觉。未来接入 dsh 工具管线时可以把同一策略暴露给其它客户端。

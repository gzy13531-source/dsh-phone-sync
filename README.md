# 手机同步界面（dsh-phone-sync）

你还在为人离开电脑而无法查看和操作harness而烦恼么？本插件的作用就是将harness上的消息、图片、权限审批和提问选择送到手机端H5网页上，让你通过手机端H5操作电脑上的deepseek harness！当然，插件本体功能只在局域网内实现手机端H5网页操作，上公网网络风险太高，而且想必各位大佬都有自己的从公网链接自家局域网的方法。

DeepSeek Harness 桌面端插件 + 配套手机 H5 前台。

仓库：[github.com/gzy13531-source/dsh-phone-sync](https://github.com/gzy13531-source/dsh-phone-sync) · 问题反馈：[Issues](https://github.com/gzy13531-source/dsh-phone-sync/issues)

手机 H5 只做一件事：**把桌面 Harness 中选定的会话拿到手机上看，并把你的文字回复、权限审批和提问选择送回桌面 Harness**。它不运行 Agent，不直接读写文件，也不提供终端，也不会替你自动批准或自动选择。手机上的回复通过桌面 Harness 的 `SessionController.prompt` 进入对应会话，由桌面端的 Agent 正常执行；审批与提问由桌面 Harness 的审批/提问机制确认后生效。

> **English overview.** Phone Sync adds a “手机同步” panel to the DeepSeek Harness desktop sidebar. Choose which sessions the phone may see and how many recent question-and-reply pairs to load per session (default 5). The bundled mobile H5 page is a remote front-end: it reads those recent pairs and their images, shows pending permission approvals and model questions, and sends your typed replies and choices back through a token-protected local-network HTTP endpoint. The desktop Harness remains the only place where agents execute and where approvals and answers are applied. The phone never runs an agent or accesses files or a terminal, and it never approves or chooses on its own. No reminders.
>
> Still worried that you can't view or operate Harness when you're away from your computer? This plugin sends Harness messages, images, permission approvals, and question choices to a mobile H5 web page, so you can operate DeepSeek Harness on your computer from your phone! Of course, the plugin itself only supports operating the phone H5 page within a LAN; exposing it to the public internet is too risky, and I'm sure many of you power users have your own way to connect to your home LAN from the public internet.

## 功能

- 桌面 DSH 界面侧边栏新增「手机同步」面板。
- 勾选要展示给手机的 Harness 会话；未勾选的会话对手机完全不可见（包括其图片）。
- 每个会话显示最近的 N 对「用户提问 + Harness 回复」，更早的对话不会加载到手机端。
  - 默认最近 **5** 对，可调范围 **1–50** 对。
  - 支持全局默认值，也支持给单个会话单独设置条数（留空跟随默认值）。
  - 手机端约每 3 秒刷新一次；条数只在桌面插件中调整，H5 不提供条数设置。
- 显示会话中的图片（点击缩略图查看大图）：既包括消息里的图片附件，也包括回复正文中以本地 Markdown 图片语法引用的图片，例如 `![诊断图](<H:/项目/out/diagram.png>)`、`![图](./assets/a.png)` 或 `file:` 地址（支持 PNG/JPEG/GIF/WebP/BMP/AVIF，单张不超过 30 MiB；相对路径按会话工作目录解析）。
- 本地 Markdown 图片由桌面服务确认为「当前展示范围内的消息引用」后，才以图片字节转发给手机；手机端不接收原始磁盘路径，也不能指定任意路径读取文件。不在当前展示范围内的图片、伪装成图片的文件和非图片文件不会提供给手机。聊天里写成代码块或行内代码的 Markdown 示例会保持原样，不会被当成图片。
- 手机回复框：发送成功后由桌面 Harness 排队处理；发送失败会保留已输入内容，重试时复用同一个请求 ID 以避免重复发送。
- 手机审批与提问：桌面 Harness 向用户申请权限时会显示审批卡片，模型提问时会显示题目、选项、多选/单选和自定义回复输入框（如该题允许）。你的选择会提交回桌面 Harness 并立即生效，等同于在桌面端操作；手机不会自动替你选择或批准，也不会弹出提醒。
  - 待处理的审批/提问卡片从输入框上方（页面底部）弹出，并把对话内容向上顶，新卡片出现时保持最新消息可见；不会从页面顶部插入。
  - 只显示当前已勾选共享的会话的待处理项；取消共享或取消勾选后，手机不再能看到或处理它们。
  - 权限审批选择「允许一次」或「拒绝」；模型提问支持单选、多选、跳过和自定义回复；计划审批与审批式提问会显示对应的专用选项。
  - 直接发起的一次性权限审批只提交「允许一次 / 拒绝」；以模型提问形式出现的审批确认按桌面下发的选项显示（可能包含桌面提供的始终允许/始终拒绝等专用选项）。若桌面端已处理或问题已超时，手机上的卡片会被移除，重复提交会提示失效。
  - 已提交的审批/提问会作为「你」的回复显示在手机端对话里：上方是灰色小字的问题，下方是正常字体的你的回答。桌面会话通常不会把这类选择记成一条用户消息，因此手机端只记录已经提交成功的回答（持久化在 `%DSH_HOME%/phone-sync/replies.json`，每个会话最多保留最近 100 条、最多 200 个会话），且只显示在当前展示窗口内；失败或未提交的输入不会出现。
- 不包含提醒功能。

## 目录

| 路径 | 作用 |
| --- | --- |
| `plugin/index.js` | Cordis 宿主插件入口，注入 `sessionController`、`attachments`、`typertGateway`，启动手机 HTTP 服务 |
| `plugin/server.js` | 手机 H5 与桌面设置所需的本地 HTTP 服务、路由、令牌鉴权和 Host/Origin 校验 |
| `plugin/history.js` | 会话分页读取，把事件组装成最近 N 对用户/助手对话 |
| `plugin/markdown-images.js` | 识别回复正文里的本地 Markdown 图片引用，生成不透明媒体键，并校验图片字节格式 |
| `plugin/interactions.js` | 以 owner 客户端接入 Typert Gateway 的转发事件流，收集当前会话的权限审批/模型提问，校验手机提交的选择并回传给桌面 Harness |
| `plugin/replies.js` | 持久化手机端已提交成功的审批/提问回答，供手机对话中回显「我的回复」 |
| `plugin/settings.js` | 持久化令牌、默认条数与勾选的会话（`%DSH_HOME%/phone-sync/settings.json`） |
| `client/client.js` | DSH Web 客户端插件：侧边栏入口、「手机同步」设置面板 |
| `mobile/` | 手机 H5 静态页面（`index.html`、`app.js`、`style.css`、`icon.svg`） |
| `locale/` | 插件管理界面与市场使用的中英文显示名称和说明（`en.json`、`zh.json`） |
| `icon.svg` | DSH 插件列表与详情页使用的图标 |
| `assets/icon-180.png` | 社区插件市场卡片使用的 180×180 PNG 图标 |
| `cordis.patch.yml` | 安装插件时由 DSH bundle 层自动插入宿主插件行 |
| `test/` | 历史分页、设置存储、HTTP 服务、手机审批/提问协议、客户端协议与发布包元数据测试 |

## 安装

### 环境要求

- 带 DSH Web 界面的 DeepSeek Harness（桌面端或 Web 端），DSH 版本范围 `^0.4.0-rc.1`；当前验证版本为 `0.4.0-rc.1`。
- 开发与自动化测试需要 Node.js ≥ 22.12.0；使用 DSH Desktop 自带 runtime 时无需另外安装 Node.js。
- 无第三方运行时依赖，也不需要构建步骤。

### 安装方式

1. **插件界面（推荐）**：在 DeepSeek Harness 的「插件」或「插件市场」中搜索 `dsh-phone-sync`（显示名称「手机同步 / Phone sync」）并安装。如果侧边栏还没有出现入口，重新加载页面或重启 DeepSeek Harness 桌面端。
2. **命令行（npm）**：
   ```powershell
   dsh plugin --profile desktop add dsh-phone-sync
   ```
   如果终端提示找不到 `dsh`，优先使用插件管理界面，或用 DSH 安装目录内 `runtime/cli/bin/dsh.cmd` 的完整路径调用（PowerShell 中路径含空格时使用 `& "完整路径"`）。
3. **命令行（仓库目录或 Release 的 `.tgz`）**：
   ```powershell
   dsh plugin --profile desktop add "file:H:/path/to/dsh-phone-sync"
   ```
   把引号中的路径换成插件目录或 `dsh-phone-sync-<版本>.tgz` 的绝对路径即可。Windows 路径建议使用正斜杠 `/`。

安装时 DSH 会读取 `package.json` 的 `dsh.bundle.patch` 与 `dsh.client`，把宿主插件和浏览器端面板一起加载；`locale/` 与 `icon.svg` 提供插件管理界面的显示名称、说明和图标。

> 不要直接编辑 `%DSH_HOME%\profiles\...` 里的 `package.json` 来手动拼插件列表；优先通过 `dsh plugin` 或 DSH 插件管理界面安装。`cordis.patch.yml` 是随包自动应用的层。

## 使用

1. 打开 DeepSeek Harness 界面，在左侧边栏点「手机同步」。
2. 面板会显示「手机访问地址」：手机与电脑连同一个 Wi-Fi / 局域网后，用手机浏览器打开**局域网**地址；也可以先用「本机」地址在电脑浏览器里试。地址中的 `token` 是访问凭证，复制地址就等于复制了访问权限，请只发给自己。
3. 在「展示范围与条数」中：
   - 勾选允许手机查看的会话；
   - 设置默认最近对话对数（初始为 5）；
   - 可选地给某个会话单独设置条数；
   - 点击「保存并应用」。设置立即生效，手机端下一次刷新（约 3 秒）自动使用新范围。
4. 手机页面：
   - 顶部切换已共享的会话；会话标题旁显示运行状态。
   - 中间只显示最近 N 对对话；更早的内容不会出现在手机端。图片可点开查看大图。
   - 有权限审批或提问时，卡片会从输入框上方弹出，并把对话内容向上顶。提交成功后，你的选择会以「你」的消息留在对话中（灰色小字问题在上、正常字体回答在下）。
   - 底部输入回复，点「发送」。桌面 Harness 收到后会在原会话中执行；手机只负责显示和转发文字。

### 网络与安全提示

- 服务默认监听 `0.0.0.0` 的 `8787` 端口，以便同一局域网内的手机访问；如果端口被占用会自动尝试后续端口（默认再试 10 个，客户端也会自动探测）。实际端口以面板显示为准。
- 手机访问必须携带正确令牌（`Authorization: Bearer <token>`，或在打开页面时通过地址参数带入一次，随后页面会把它从地址栏移除并存入 `localStorage`）。
- 桌面设置接口只允许本机回环连接访问，并校验 `Host` 与 `Origin`，避免局域网内其他设备修改设置或偷看令牌。允许的页面来源是本机 Web 地址（`http://127.0.0.1:*` / `http://localhost:*`）以及 DeepSeek Harness 桌面端内置页面使用的 `dsh-app://app`；其他自定义协议或伪造来源一律拒绝。
- 手机端只暴露以下能力：列出已共享会话、读取会话最近 N 对对话/对应图片与本人已提交的审批/提问回答、读取当前待处理的权限审批/提问并提交你的选择、向当前会话提交文字回复。没有任何文件、终端、提醒或设置接口，也不会自动代替用户做决定。
- 这是局域网明文 HTTP 服务，不包含 HTTPS。请只在可信的家庭/办公 Wi-Fi 使用；公共 Wi-Fi 或开启了 AP 隔离/访客隔离的网络可能无法访问，可以改用电脑热点，并在 Windows 防火墙提示时允许专用网络访问。
- 令牌与设置保存在 `%DSH_HOME%\phone-sync\settings.json`，手机已提交的审批/提问回答保存在同目录的 `replies.json`（未设置 `DSH_HOME` 时目录是 `%USERPROFILE%\.dsh\phone-sync\`）。删除 `settings.json` 并重启 Harness 会生成新令牌，并使旧手机链接失效；之后需要重新勾选会话。删除 `replies.json` 只会清空手机端的历史回答回显，不影响会话和设置。

### 可选配置

宿主插件支持通过 Cordis 配置覆盖默认行为（例如在 profile 的用户层中给 `dsh-phone-sync` 行传配置）：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `host` | `0.0.0.0` | 手机服务监听地址；只想本机演示时可改为 `127.0.0.1` |
| `port` | `8787` | 首选端口；面板和客户端会探测从该端口起的一小段范围 |
| `portAttempts` | `10` | 端口被占用时顺延尝试的次数（最多 50） |
| `pairCount` | `5` | 首次生成设置时的默认最近对话对数（1–50） |
| `dataDir` | `%DSH_HOME%/phone-sync` | 设置与已提交回答的存储目录 |

## 开发与测试

```powershell
npm test
# 等价于：
node --test --test-isolation=none test/*.test.mjs
```

`--test-isolation=none` 用于在 DSH 的 Windows 沙箱中避免 Node 测试运行器为每个文件创建子进程时被拒绝（`spawn EPERM`）。在普通终端里，如果环境允许，也可以直接 `node --test test/*.test.mjs`。

发布前可检查包内容：

```powershell
npm pack --dry-run
```

测试覆盖：

- `test/history.test.mjs`：最近 N 对对话的分页组装、只读取所需分页、更早内容不返回、用户消息识别与图片保留、同一次用户提问下的多条 Harness 回复保持独立分段。
- `test/settings.test.mjs`：默认条数、范围校验、按会话覆盖、持久化与令牌生成。
- `test/server.test.mjs`：手机 API/静态页、令牌鉴权、局域网 Host 校验、设置接口回环限制与 CORS（含桌面端 `dsh-app://app` 来源）、只读共享会话、本人已提交回答的窗口过滤、附件与本地 Markdown 图片按当前窗口授权和字节校验、回复转发与幂等 ID、错误响应不泄露内部细节。
- `test/markdown-images.test.mjs`：本地 Markdown 图片语法解析（绝对/相对路径、`file:` 地址、空格与中文路径、Windows 盘符与 UNC）、代码区/转义不误识别、外链与非图片不纳入、媒体键与图片魔数校验。
- `test/client.test.mjs`：浏览器端插件的加载结构、设置草稿和校验行为、手机端底部交互卡片与本人回复的渲染标记、每条 Harness 回复独立渲染并与手机回复按时间交错排列。
- `test/interactions.test.mjs`：审批/提问事件的标准化与显示字段、选择校验（单选/多选/自定义/跳过/计划审批/审批式提问）、成功提交后的回答记录与失败不记录、会话隔离、并发与失效处理、桌面网关回传和重连行为、手机 API 集成。
- `test/replies.test.mjs`：手机端回答记录的校验、去重、排序、持久化重载、损坏回退和数量上限。
- `test/package.test.mjs`：发布清单、DSH 版本范围、导出资源、中英文元数据、图标与 README 的校验。

### 验证记录

- 自动化测试：当前版本共 **50** 项，全部通过。
- 在 DSH `0.4.0-rc.1` 桌面端实际验证了插件激活、侧边栏「手机同步」面板、服务状态、会话分享设置、手机 H5 页面访问，以及真实会话最近对话与本地 Markdown 图片的读取。
- 回复转发、会话读取和图片授权链路由模拟 `SessionController` 的集成测试覆盖；自动化测试不调用真实模型。

## 常见问题

- **面板显示「手机同步服务未连接」**：确认插件已安装并重新加载 DSH；若 `8787` 被其他程序占用，插件会自动尝试后续端口，面板会扫描同一范围（默认 `8787–8796`），请确认防火墙没有拦截本机回环端口。当前版本已允许桌面端内置页面来源 `dsh-app://app` 访问本机设置接口；如果仍提示未连接，请确认 `http://127.0.0.1:8787/api/admin/status` 返回 200 且已更新到最新插件版本。
- **手机打不开地址**：确认手机和电脑在同一局域网、未开启 AP/访客隔离，并允许 Windows 防火墙的专用网络访问。实在不通时先复制面板里的「本机」地址在同一台电脑浏览器验证，再排查局域网。
- **手机提示令牌失效**：删除 `%DSH_HOME%\phone-sync\settings.json` 后重启 DSH 会重新生成令牌；打开桌面插件复制新的带令牌地址。
- **会话看不到**：手机只显示桌面插件里勾选且当前仍存在的 Harness 会话；被取消勾选、删除或归档的会话会从手机列表消失，对应详情和图片请求也会返回 404。
- **手机里直接显示了 `![说明](<H:/...png>)` 这样的 Markdown 文字**：先确认桌面端已安装包含本地 Markdown 图片支持的版本并重新加载了插件；仍显示原文时，检查图片扩展名是否为受支持的位图格式、文件是否仍然存在且不超过 30 MiB。若图片是 `svg`、外链 `http(s)` 或图片文件实际不是受支持的图片格式，会保留原文或显示「图片加载失败」，这是预期行为。被代码块包裹的 Markdown 示例也会按原文显示。

## License

MIT © 2026 gzy13531-source

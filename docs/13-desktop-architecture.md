# 13 · Kraken Desktop 独立桌面端架构

**本地可运行版 · 2027-01-01 · macOS Apple Silicon**　[子 Agent 与消息箱](14-agent-runtime.md) · [Web 与 CLI](10-agent-server.md)

用户安装后双击打开 Kraken，选择本地项目，就能发任务、审阅补丁、确认命令和查看测试结果。无需打开浏览器、安装 VS Code、手动启动服务或填写端口。首版 macOS 应用自带运行 Agent 所需的 Node.js 环境。

**桌面应用自己管理 Agent 的生命周期。** 采用 Electron + TypeScript，界面用 Chromium 和 React。窗口负责交互，主进程管理系统权限和项目，每个活跃项目有一个独立的 Agent 工作进程。桌面走私有进程通信（IPC），Web 和远程模式 CLI 继续走 HTTP + SSE。两条路径共用回合调度和执行核心。

![工作台与进程架构。项目 A 等待批准计算器补丁，项目 B 继续运行测试。](design/kraken-desktop.svg)

## 1 · 从一个用户动作看整个系统

在 [计算器示例](../examples/buggy-calculator/calculator.js) 中，用户让 Kraken 修复加法。与此同时，另一个项目正在跑回归测试。上图是交互设计示意，文末附实际窗口截图。

1. **打开项目。** 主进程弹出系统目录选择器，解析真实路径，登记目录身份后返回稳定的 `workspaceId`。选择最近项目时重新核对目录身份。
2. **发起任务。** 左栏按项目分组展示会话。中间列新建或选中会话，收到首份快照后再提交。输入框在执行期间提供「调整当前任务」「排到下一轮」和「停止」。
3. **审阅改动。** 工作进程准备好补丁，右栏显示 `calculator.js` 的减号变加号。用户批准后，工作进程再次核对文件、执行写入并报告结果。若用户已在编辑器中改过文件，显示冲突，保留用户的改动。
4. **查看验证。** 时间线分别展示补丁应用结果和测试退出码。切去看另一个项目时，当前任务继续。需要审批时，左栏标出所属会话，系统通知可跳回对应位置。
5. **再次打开。** 恢复上次项目和会话。仍在运行的进程提供最新快照，已经退出的进程只能从磁盘恢复历史和已保存的任务结果。

首版以项目、会话和变更审阅为主。完整代码编辑器、交互式终端、同一目录并行写入、跨机器控制和云同步留到后续。普通对话仍可在项目会话里进行。

### 全局默认模型与项目独立配置

点击输入框旁的模型名，或用 `⌘,` 打开项目设置。选择「全局默认」，填写服务地址、模型 ID 和 API Key，再点「设为全局默认」。如果当前项目已有密钥，同一服务和接口地址下可以勾选「将当前项目的密钥复制为全局密钥」。复制由主进程完成，原项目的密钥会保留。

- 新项目自动跟随全局默认。升级前已有的项目保留独立配置，可在项目设置选择「全局默认」后保存。首次设置全局默认的项目也会跟随。
- 选择「项目独立」可恢复并修改项目原有的模型和凭证。两种配置分别保存密钥，留空只保留所选范围内同一地址的原值。自定义兼容接口支持匿名访问，OpenRouter、火山方舟和 Responses 缺少密钥时会提示配置。
- 全局变更影响所有跟随项目及其后续定时任务。相关项目有任务、审批或待发消息时，需等处理完再更新。推理强度、上下文预算、压缩比例、工具权限和 Shell 开关始终按项目保存。

### 命令、目标与会话管理

在输入框键入 `/`，用方向键选择、Tab 补全，或用 `/help` 查看命令。`/new` 新建会话，`/model` 和 `/settings` 打开项目设置，`/review` 打开审阅。Demo 可用 `/goal /files` 试走一个离线回合。

在线运行 `/goal 修复失败测试并给出验证结果` 时，项目工作进程把目标交给原有 `AgentService`。主 Agent 通过 `goal_report` 报告完成、阻塞或下一步进展。只有最后有效的进展报告才能触发续轮。缺少报告、出现错误或连续运行五轮就暂停。`/pause` 或 `/stop` 停止本轮，`/resume` 继续，`/cancel` 取消目标。恢复会重新获得五轮额度，程序重启后不会自动调用模型。完成状态来自模型报告，验证证据仍需核对。

`/archive` 隐藏当前会话，`/restore` 打开归档列表。`/delete` 经确认后永久删除本地日志、目标、子任务和命令历史，保留项目文件。会话仍在运行或有待处理的审批、输入或后台任务时禁止归档和删除。

### 定时任务

打开项目后，点侧栏「定时任务」或输入 `/schedule`。选择「新建任务」，填写名称和发给模型的内容，再选择仅一次、固定间隔（分钟）、每天或每周的指定日期。日历时间按电脑本地时区计算。离线 Demo 可以填 `/files`，保存后点「立即运行」试用。

![定时任务和执行记录，截图使用离线 Demo](design/kraken-desktop-schedules.png)

- 每次执行都新建独立会话，沿用该项目执行时的模型、工具权限和插件。后台执行不会切走当前对话，也不会接管其他会话的浏览器。需要审批或回答时，展开「运行记录」并打开对应会话处理。列表保留最近 10 次执行，状态只反映这一轮是否正常结束。
- 可以编辑、暂停、恢复或删除计划。暂停保留正在执行的回合，如需中止请打开对应会话并点击停止。单次计划提前运行后，到点不会再执行。重复计划手动运行时保留下一次的原定时间。
- 计时由桌面应用的[主进程](../desktop/scheduler.ts)负责。macOS 关闭窗口后仍可运行，完全退出应用或电脑休眠时暂停执行。应用重开或唤醒后，每个计划错过的多次触发合并为一次。项目有任务、待答问题、审批或待发消息时等它空闲。
- 宿主在调用 Agent 前先保存本次执行记录及下次时间。中断的回合会标为「已中断」，请核对会话再决定是否重跑。删除计划或移出最近项目会清除相关计划，保留已经生成的会话。

### 上下文窗口与推理强度

打开项目后，点击输入框右下方的「上下文窗口」或输入 `/context`。新会话和离线 Demo 都可以直接设置。在「最大上下文窗口」里选择自动、32K 至 1M 的预设、「自定义 tokens」或「按字符数限制」。手动指定 token 数时，调整压缩比例可以预览阈值。在线模型还可选择推理强度。项目空闲时保存，下一轮生效。主 Agent 每轮默认最多 2,000 步，连续 10 分钟没有模型输出会超时。

![直接设置自定义 token 上限、压缩比例和推理强度](design/kraken-desktop-context.png)

输入框下方显示最近一次请求的占用。悬停可看输入、输出、窗口来源、上次请求压缩阈值、当前压缩比例与本轮模型步数上限。用量来自模型接口或标有「约」的本地估算。详见[压缩策略](05-sessions-and-context.md#超过阈值后如何继续)。

![最近一次请求用量和阈值，截图使用本地模拟模型](design/kraken-desktop-usage.png)

### 用量与费用

点击输入框下方的「会话用量」或费用数字，或输入 `/usage`。选择「整个会话」「本轮」「最近请求」查看费用、请求次数、缓存命中率和输入输出明细。面板按[会话记录统计](05-sessions-and-context.md#会话费用和缓存命中)，重新打开会话也可以查看。

![用量与费用面板，截图使用本地模拟接口](design/kraken-billing.png)

### Canvas 与图片

点击项目顶部的「打开画布」，或在在线会话输入 `/canvas`，可预览内置示例、粘贴 JSON 或打开 Obsidian 的 `.canvas` 文件。详见 [Canvas 语法、地图、图片和组合卡片](16-canvas.md)。让模型用 `render_canvas` 展示列表、地图、图表、页面、文档或代码。卡片可以放大、切换源码和复制。离线 Demo 输入 `/canvas` 可试用静态图表。

![离线示例的 Canvas 图表卡片](design/kraken-desktop-canvas.png)

要做一组可点击的新闻卡片，可以要求模型「用 HTML Canvas 列出每条新闻，让标题、摘要和缩略图一起链接到原文」。每条使用 `<a href="https://example.org/article">…</a>` 包裹。悬停查看目标地址，点击或聚焦后按 Enter 打开原文。桌面端在当前会话右侧浏览器打开，Web 端打开新标签页。历史画布里已有的绝对 HTTP(S) 链接也可使用。相对文件路径和脚本跳转不会生效。

![可点击的 HTML 画布，使用本地测试页面](design/kraken-desktop-links.png)

无链接的 HTML 和 SVG 继续作为静态图片预览。带链接的 HTML 只在禁止脚本和外部请求的独立文档中重建允许的排版元素及内嵌位图。由宿主校验点击对应的网址，画布不直接导航。打开链接不会调用模型。

对话支持 Markdown 图片和 `show_image` 工具，点击图片可放大。离线 Demo 输入 `/image logo.png` 可以预览项目中的同名文件。本地图片上限为 10 MB，支持 PNG、JPEG、WebP、GIF、AVIF、BMP。工具只返回路径和标题，预览读取的像素不会传给模型。项目外绝对路径须先点击并确认。外部 HTTPS 图片须点击加载，来源还要允许匿名跨域访问。

![离线示例的本地图片卡片](design/kraken-desktop-images.png)

### 技能与本地插件

1. 点击输入框下方的「扩展」或输入 `/skills`。当前项目下的 `.agents/skills/<名称>/SKILL.md` 会自动出现。「添加技能」可选择单个 `SKILL.md`、所在文件夹或包含多个技能的目录。技能文件需有 YAML 头部和非空的 `description`。技能目录内的配套文档可由 `read_skill` 按需读取。
2. 用 `/plugins` 打开「本地插件」，选择插件根目录并核对信任提示。可以先用仓库里的 [team-qa](../examples/plugins/team-qa) 试用。支持 Agent Plugins v1 的 `plugin.json` 和 `.codex-plugin/plugin.json`，详见[插件格式和命令审批](04-tools-and-permissions.md#skills-与本地插件)。插件清单检查和刷新不会执行插件代码。
3. 在在线会话中键入 `$` 搜索，按方向键选择，用 Tab 或回车插入。示例为 `$team-qa:review 请核对补丁的测试证据`。也可直接点击技能插入已有草稿。离线 Demo 在空输入框选中技能后会填入 `/skill team-qa:review`，发送即可查阅正文。
4. 「本地插件」列出版本、技能、Hook 事件和本地 MCP 服务，「技能目录」管理额外来源。开启 Shell 后，Hook 和 stdio MCP 受当前项目的工具权限控制。审批预览可能包含命令和参数，自动审核可能把预览发给模型，请勿将密钥写进命令或参数。插件依赖的外部运行时需已在本机安装。

![技能与插件面板中的项目技能、个人目录和 team-qa 插件](design/kraken-desktop-skills.png)

主进程只接受系统选择器返回的新增路径。目录授权按项目保存，绑定规范路径和目录身份。项目空闲时可启用、停用或移除，下一轮就会生效。移除保留本地文件，移出最近项目会清除该项目的扩展授权。已发送的技能正文快照或工具结果仍保存在原会话中。目录里的文件变更会在刷新和新回合时重新读取，目录被替换后需重新选择。

[工作进程](../desktop/worker.ts) 在展示清单和执行回合前复核来源，沿用同一套目录扫描、技能点名和工具注册逻辑。子任务不继承额外的本地插件或技能目录。同一进程中每个会话按来源记录初始化结果，新插件可收到 `SessionStart`，已有插件不会因此重复初始化。

### 与 Agent 共用侧边浏览器

输入 `/browser` 或点击浏览器按钮，输入 HTTP(S) 地址，也可预览本机服务。工具栏按钮可隐藏页面，面板关闭按钮或切换会话会销毁当前页面。页面运行在临时 Chromium 分区内，没有桌面预加载接口，禁用弹窗、下载和设备权限。

主会话的 `browser` 工具支持打开页面、读取当前视口、点击、填写普通文本和滚动。只读模式禁用该工具。完全权限下连续操作无需逐次确认，其他模式逐次确认。插件仍可以拦截操作或要求审批。操作在可见的侧边栏执行，子代理无法调用。打开与读取操作最多提取 7,000 个字符和 40 个控件，结果会进入本地会话和当前模型上下文。请先核对页面和待填内容，避免让模型接触敏感信息。

### 外部 Chrome

输入 `/chrome` 启动或聚焦当前会话专用的 Google Chrome 窗口。主进程通过私有管道连接临时用户目录中的首个标签页。初始页显示 `🔵 Kraken · 受控标签页`，打开网页后保留 `🔵 Kraken ·` 前缀和网页标题。网页更新标题时会补回前缀。其他标签页不加标识，Kraken 不连接个人 Chrome。关闭窗口或切换会话会释放连接并清理临时目录。

主 Agent 可通过 `chrome` 工具打开 HTTP(S) 页面、读取、填写、点击和滚动。完全权限下无需逐次审批，页面内容会进入会话并发送给模型。只读模式禁止模型操作浏览器，其他模式逐次确认。插件 Hook 明确要求审批或拦截时仍会生效。

## 2 · 进程边界

| 位置 | 持有的状态与职责 | 对外提供 |
| --- | --- | --- |
| 窗口 Renderer | 当前选择、草稿、滚动与折叠状态，消息和工具时间线，待审批视图 | 用户明确触发的操作，按会话订阅与退订 |
| 预加载脚本 Preload | 逐项声明允许调用的方法，缓存首帧前的消息，清理监听器 | 受限的 `window.kraken` 接口，不暴露 Node、原始 IPC 或任意文件访问 |
| 桌面主进程 Main | 项目注册表、窗口授权、凭证、系统通知、工作进程的创建与回收 | 目录选择、会话路由、进程状态和安全设置 |
| 项目工作进程 Worker | 一个 `AgentService`，管理活动回合、等待审批、输入队列、后台命令与订阅 | 接收已校验的业务命令，返回结果、会话事件和项目活动摘要 |
| 共用执行核心 | [runTurn](../src/core/agent.ts)、模型、工具、策略、[SessionStore](../src/session/store.ts)、[ShellJobs](../src/tools/jobs.ts) | 继续负责模型循环、文件操作、工具权限、会话日志和任务快照 |

选择 Electron 的主要原因是当前 Agent 和工具链已经运行在 Node.js 上。可以用 [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process) 承载现有代码，把同步日志写入、模型调用和命令调度移出界面与主进程。代价是安装包体积和每个活跃项目的内存开销。项目按需启动，最近项目列表只读索引，不为每条历史记录启动进程。

### 两种入口共用一套调度逻辑

[startAgentServer](../src/server/server.ts) 保留 HTTP 路由、静态资源、来源校验和 SSE 推送。[AgentService](../src/server/agent-service.ts) 统一处理会话投影、审批、后台续轮、子任务控制与订阅。

```mermaid
flowchart LR
    Window[桌面窗口] -->|Preload| Main[桌面主进程]
    Main -->|私有 IPC| Worker[项目工作进程]
    Web[Web 和远程 CLI] --> SDK[AgentClient]
    SDK -->|HTTP + SSE| Server[本机 HTTP 适配器]
    Worker --> Service[AgentService]
    Server --> Service
    Service --> Core[runTurn]
    Direct[CLI 直接模式] --> Core
    Core --> Runtime[AgentRuntime、模型、工具和会话日志]
```

图中箭头表示代码依赖。桌面工作进程和本机 HTTP 服务各自实例化 `AgentService`。桌面默认不监听 TCP 端口，现有 `serve` 独立运行，Web 和 CLI 无法直接接管桌面中的活动审批。当前本机 HTTP 服务允许可访问该端口的本机进程提交任务和审批，随机端口也不能证明调用方身份。以后若开放跨端接管，需要单独设计授权、撤销和工作区绑定。

### 项目如何并发

- 主进程维护 `realpath → workspaceId → worker` 映射。应用单实例，同一路径的别名复用同一进程。拒绝把应用数据目录或其祖先、子目录作为项目。拒绝同时登记根目录互相包含的两个项目。
- **每个会话同时运行一个根回合。** 同项目新建会话可以并行运行，各自拥有审批、取消、消息队列、目标续跑和子 Agent 树。重复启动同一会话才会返回 `turn_busy`。侧栏圆点显示各自状态。切换会话后模型和普通工具继续工作，内置浏览器和受控 Chrome 仍按前台会话释放。定时任务仍等项目空闲才自动启动。
- 同一个 Worker 内，`apply_patch` 在实际写入前按项目排队，轮到时重新检查原文件。若另一个会话已改动同一文件，旧补丁将失败，需重新读取再生成。Shell、后台进程及其他编辑器仍共享文件。
- JSONL 锁只保护同一个会话日志。[补丁写入前的二次检查](../src/tools/patch.ts) 无法协调其他独立进程。需要同一仓库多任务并行改代码时，优先为每个任务分配独立 Git worktree。

## 3 · 命令与事件怎样往返

沿用[协议 v1](../src/server/protocol.ts) 的 `SessionSnapshot`、`TurnState`、`PendingApproval` 和 `ServerFrame`。Web 使用 [AgentClient](../src/client/client.js)，桌面的 [DesktopBridge](../desktop/shared.ts) 由 [preload](../desktop/preload.ts) 暴露给本地窗口。以下节选启动回合的相关方法。

```ts
type Target = { workspaceId: string; sessionId: string }
interface DesktopBridge {
  chooseProject(): Promise<ProjectView | null>
  createSession(workspaceId: string): Promise<SessionSummary>
  watchSession(target: Target, onFrame: (frame: ServerFrame) => void): {
    ready: Promise<void>  // 首帧快照已应用
    dispose(): void       // 只释放订阅
  }
  startTurn(target: Target, message: string): Promise<TurnState>
  approve(target: Target, approvalId: string, approved: boolean): Promise<void>
  cancelTurn(target: Target, turnId: string): Promise<void>
  cancelJob(target: Target, jobId: string): Promise<void>
}
```

| 命令或事件 | 关键约束 |
| --- | --- |
| `chooseProject`、`openRecent` | 用户从系统对话框选目录，最近项目只传已登记的 ID。主进程校验来源窗口、主框架及项目授权 |
| `sessions`、`createSession`、`watchSession` | Worker 校验项目与 Provider 归属。订阅先给快照，再发增量，释放订阅不取消任务 |
| `startTurn`、`queueInput`、`removeInput`、`resumeFollowUps` | 启动新回合或把 `steer` / `follow_up` 绑定当前 `turnId`。沿用消息长度、队列上限和失败暂停规则 |
| `approve`、`cancelTurn`、`cancelJob` | 分别绑定 `approvalId`、`turnId`、`jobId`。审批只能处理一次。停止命令与停止回合分开呈现 |
| `agentAction` | 以当前项目、会话、根回合和 Agent ID 定位，支持发信、唤醒与停止。历史任务只读 |
| `onHostEvent` | 主进程聚合各 Worker 的活动会话、运行状态、待审批数和后台任务数，切换项目后侧栏继续更新 |

**启动与退出。** 主进程启动打包好的 Worker，传入已授权的项目根、独立数据目录与配置。Worker 完成初始化后回应协议版本和项目 ID。握手不匹配或超时，主进程停止该进程并显示诊断，界面保留尚未提交的内容。应用退出时通过专用管理消息关闭 Worker，窗口无权直接终止进程。

**路由与校验。** [ProjectWorker](../desktop/project-worker.ts) 在每个工作进程内递增请求 ID，preload 为每次订阅生成随机标识。[主进程](../desktop/main.ts) 校验窗口来源、主框架、窗口代次、项目身份和工作进程对象。[工作进程](../desktop/worker.ts) 只接受白名单命令，由服务再次核对会话和操作目标。请求 ID 只用于关联响应，提交超时后需要先核对状态。

**视图更新。** [桌面会话控制器](../desktop/renderer/useWorkspace.ts) 切换会话时废弃旧订阅。[时间线投影](../desktop/renderer/session.ts) 和[任务树](../desktop/renderer/agents.ts) 可从完整快照重建。Web 通过[独立视图](../web/agents.js)消费同一组事件。CLI 保留[单回合等待逻辑](../src/client/remote-turn.ts)。

| 收到的数据 | 客户端行为 |
| --- | --- |
| `snapshot` | 核对 `snapshot.session.id`，整体替换历史、回合、审批、队列和任务。仍在运行的回复从 `draft` 和子 Agent 临时增量恢复。未发送的输入按会话另存 |
| `event` | 追加可见事件。回答与思考增量分开暂存，完整消息接替临时文本。按调用 ID 配对工具和结果 |
| `state` | 替换 `turn / approvals / inputs`。只有当前审批列表可以生成操作按钮。终态清除临时文本 |
| `jobs` | 替换该会话的后台命令摘要。现有事件只提供状态、命令与退出信息，实时终端输出需要另设接口 |

事件可能比提交回执先到。回执只用于确认请求归属，不能把已经完成的回合改回运行中。通信中断时暂停写操作，恢复订阅后以新快照为准。提交结果不明时保留草稿并提示核对，禁止自动重发。审批过期时撤掉旧卡片并刷新。侧栏的活动摘要只负责导航，进入会话后重新核对审批。

### 回答模型的问题

在离线 Demo 中输入 `/ask`，依次体验单选、多选和文字回答。真实模型可按需调用 `ask_user_question`。切回会话或刷新窗口后，客户端从仍在运行的项目 Worker 恢复待答问题。尚未提交的草稿只保存在当前界面。

![多选题可同时勾选代码和测试，并填写补充说明](design/kraken-desktop-questions.png)

提交后，项目 Worker 将[结构化回答](10-agent-server.md#向用户提问)交还同一次工具调用。选择「跳过提问」会把跳过结果交给模型，点击停止则取消整个回合。回答与工具审批分开处理。

## 4 · 补丁审阅的证据

右侧「变更」区分三种信息。这个边界决定了用户能否相信界面的“已修改”。

| 显示 | 数据来源 | 操作 |
| --- | --- | --- |
| 待批准 | 当前 `PendingApproval.preview`。对 `apply_patch` 展示实际准备执行的补丁，解析失败则展示原文 | 按整个审批请求批准或拒绝，不能在界面悄悄删掉一部分修改 |
| 本轮已写入 | 当前 [apply_patch](../src/tools/builtins.ts) 在成功后发出 `files.changed.paths`。首版据此列出文件，结合工具结果显示异常 | 仅展示已确认的路径。多文件执行中断时提示可能部分写入，需要核查 |
| 本轮实际 diff（后续） | 在 [applyChanges](../src/tools/patch.ts) 每次成功写入后记录与 `turnId / callId` 关联的实际变更，限制大小并标出缺失部分 | 独立于项目原有未提交修改。外部编辑和任意 shell 改动无法仅靠补丁事件归因 |

批准只代表允许执行。文件可能在审批期间变化，写入也可能部分失败。反过来，[PostToolUse](../src/tools/registry.ts) 可能在写入后拦截结果。仅凭模型提议、`tool.end.ok` 或整个工作区的 `git diff` 都无法准确还原本轮改动。首版不提供一键回滚。

## 5 · 关窗、退出和异常恢复

| 动作 | 预期行为 |
| --- | --- |
| 切换会话、窗口刷新或关闭最后一个窗口 | 撤下相应界面订阅。主进程保留活动 Worker，审批超时继续计时。收到通知可重新打开对应会话，通知正文不带代码或命令 |
| 项目闲置 | 没有前台订阅、活动回合、待审批、未处理输入、运行中任务或待投递结果满两分钟后回收。最近项目记录保留 |
| 后台命令结束 | `on_exit=record` 只留档。`on_exit=resume` 由服务将结果交给当前回合，或等项目空闲后续跑所属会话。取消、失败或暂停队列时遵循[既有调度规则](10-agent-server.md#后台命令与自动续轮) |
| 明确退出应用 | 有任务或未送达输入时列出影响，可返回应用或停止后退出。先停止接单和自动续轮，再取消回合、结束持有的任务、等待日志关闭，最后退出进程 |
| Worker 异常退出 | 断开该项目的所有旧订阅，显示中断。重新打开时读取历史，旧的运行中命令标为 `unknown`。不按旧 PID 杀进程，不自动重跑工具或批准请求。遇遗留锁先核验归属 |

关窗后应用仍需存活。应用完全退出后不再提供后台执行。当前 shell 使用独立进程组，进程崩溃可能留下子进程。重启不能恢复旧审批等待、未持久化的输入队列或尚未投递的自动续轮。

## 6 · 本机数据与权限

- **项目注册表与运行数据。** 主进程在应用的 `userData` 中保存项目 ID、规范目录、最近会话与非敏感偏好。每项目独立使用 `userData/workspaces/<workspaceId>/` 作为 `home`，继续使用 `sessions/` 和 `shell-jobs/`。只把视图所需的可见事件发给窗口。桌面首版不自动导入 Web / CLI 的 `.kraken-coder` 历史，也不改写已有文件。
- **模型与密钥。** 桌面配置由用户在应用中设置，跳过所选仓库的 [环境文件和 config.json](../src/config.ts)。主进程通过 [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) 加密凭证，按全局或项目范围及规范化接口地址隔离。全局密文存入 `userData/global/`，项目密文仍在各自的 `home`。窗口只能查询凭证状态，主进程通过私有通道将密钥传入 Worker，避免进入日志、启动参数、工具环境和会话快照。
- **临时密钥。** 如果安全存储检测或实际加密失败，[Vault](../desktop/vault.ts) 仅在内存中保留新密钥，其他项目设置照常保存。若已有密文，移除前会请求确认，取消则保留原设置。系统恢复后可在聊天页点击「重试保存」，无需重输或中断任务。临时状态只在磁盘上留下一个空文件，重启后会提示重新填写，定时任务也不会自动改用匿名访问。兼容接口可在设置中显式清除记录，恢复匿名访问。
- **配置来源。** 将环境变量读取和 `.env` 写入留给 CLI / Web 的配置适配器。桌面统一向模型目录、[上下文窗口探测](../src/context/budget.ts)、[模型调用和自动审核](../src/core/agent.ts) 注入一致的凭证来源。活动回合固定配置，新配置从下一轮生效。切换后沿用 [Provider 兼容规则](../src/session/store.ts)，不兼容的历史保留并提示切回。
- **项目授权。** 默认 `ask`，shell 关闭。使用命令 Hook 和本地 MCP 需在项目设置中开启 shell，只读模式仍禁止执行。桌面支持切换审批策略，人工审批只对单次操作生效，显式禁用 [现有命令授权库](../src/permissions/command-rules.ts) 的自动查写，避免继承 CLI 的旧许可。项目里的指令和 Skills 不能提升权限。Worker 提供进程隔离，启用的 shell 仍有当前系统用户权限。
- **窗口安全。** 只加载打包资源，启用沙箱与上下文隔离，关闭 Node 集成，按 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security) 限制导航和新窗口。模型回复、文件名和命令输出按不可信内容渲染。复用服务端的 `visible` 过滤，原始 Provider 数据、指令快照和已保存密钥留在受信端。

## 7 · 启动、打包与验收

在仓库根目录运行。开发环境需要 Node.js 24+。首次安装会下载 Electron，服务和 CLI 单独使用时无需安装桌面依赖。

```bash
npm ci
npm --prefix desktop ci
npm run desktop
```

在 macOS 上构建 Apple Silicon 版本。应用目录为 `desktop/release/Kraken Desktop-darwin-arm64/Kraken Desktop.app`。可以从 Finder 双击，也可以拖到「应用程序」。[打包脚本](../desktop/package.mjs) 只收集构建产物与最小应用清单，校验 Electron 缓存、打包 ASAR 并进行本机临时签名和校验。未使用 Apple Developer ID，未公证。项目本身使用的 Git、Node.js 和其他构建工具需在本机可用。

```bash
npm run verify
npm run desktop:verify
npm run desktop:package
```

| 验收入口 | 已验证的行为 |
| --- | --- |
| [服务测试](../tests/agent-service.test.ts)与[子任务控制测试](../tests/agent-controls.test.ts) | 无需监听端口即可运行服务，HTTP 客户端保留控制能力。覆盖跨会话寻址、旧回合、取消审批及等待期间调整任务 |
| [Electron 实机脚本](../desktop/tests/smoke.cjs) | 使用临时配置和项目副本，替换系统选目录的返回值。验证真实主进程、预加载、项目进程、渲染器和文件读写。拒绝补丁时原文件不变，批准后计算器测试通过。项目中的 `.env` 未生效 |
| [桌面凭证测试](../desktop/tests/live-vault.cjs) | 模拟系统报告加密可用但实际加密抛错，用本地模型接口核对临时认证、留空保留、失败后重试、取消替换及删除。使用随机测试密钥，不访问用户钥匙串 |
| [全局模型测试](../desktop/tests/live-global-model.cjs) | 用两个隔离项目和本地接口验证显式复制、新项目继承、独立覆盖、恢复跟随、密钥更新、定时任务和跨地址隔离 |
| [子 Agent 实机脚本](../desktop/tests/live-agents.cjs) | 用本机模拟接口同时运行两个会话，切换后检查主回复与子 Agent 的流式前缀。取消其一，确认另一会话可继续发信、唤醒、审批与中断 |
| [扩展实机脚本](../desktop/tests/extensions.cjs) | 在隔离项目用本地模拟模型核对技能正文，运行真实 Hook 和 stdio MCP 服务，验证取消信任、审批、项目隔离、重载和停用 |
| 打包应用复验 | 在临时用户目录启动真实 `.app`，运行 `/agents` 并检查随机文件的两处行号。退出后重开同一配置，两个子任务、三次工具调用和七条回执均能还原。另在隔离项目使用已登记的 `team-qa`，读取技能正文后停用，重开仍保留停用状态和独立技能 |

下图为临时计算器项目中的实际窗口。执行型子 Agent 申请写入时，右栏标出任务来源和待批准的差异。

![子 Agent 等待补丁审批，右侧显示路径和文件差异。](design/kraken-desktop-approval.png)

本轮未使用线上付费模型，也未验收 Windows、Linux、Intel Mac 或公共分发。运行机制与源码对应关系见[Agent Runtime 与消息箱](14-agent-runtime.md)。

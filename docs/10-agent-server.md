# 10 · 一个 Agent，多种客户端

Web 页面和 CLI 可以连接同一个本机 `agent-server`。服务端持有模型连接、工作区、会话、执行中的回合和审批；客户端负责显示状态、提交任务、回复审批与发送取消请求。新增 VS Code 扩展时，可以继续复用这个边界。

这版提供项目自己的 **HTTP + SSE v1 协议**，不兼容 Codex 上游 app-server 协议。[独立桌面端](13-desktop-architecture.md)通过私有 IPC 接入项目进程，与 HTTP 服务复用同一个 `AgentService` 实现。各进程分别持有活动任务。VS Code 扩展尚未实现。

会话菜单可以归档、恢复或确认永久删除。运行中的会话需要先停止。详情栏按最近一次模型请求展示[上下文用量](05-sessions-and-context.md#怎样读用量)。会话支持 [Canvas 和图片预览](16-canvas.md)，侧栏可以直接打开 Obsidian 画布。点击 HTML 画布里的 HTTP(S) 原文链接会打开新标签页。Web 仅读取当前项目内的本地图片。外部 HTTPS 图片需要用户点击加载，图片服务须允许匿名跨域访问。

## 运行

在项目根目录启动：

```bash
npm run serve -- --mode learner --allow-shell
# 等价：npm run dev -- serve --mode learner --allow-shell --port 4317
```

服务从启动目录的 `.env` 读取模型配置和 API Key，默认审批策略为 `ask`。在本机浏览器打开 <http://127.0.0.1:4317/>，页面会自动连接。指定其他端口时，打开终端打印的地址。页面支持新建/切换会话、聊天、工具调用与结果、审批、取消和断线重连。省略 `--allow-shell` 时，文件读取和审批后的补丁仍可使用，shell 不可执行。

点击输入框下方的权限名称，或打开右上角「运行设置」，可以选择工具审批模式。这里也可以调整模型连续无输出时限、整轮时限、推理强度、压缩比例及最大 token 窗口。设置保存到 `.env`，从下一轮任务生效。其他客户端打开设置时会重新读取最新值。手动配置见 [模型配置](06-providers.md)。

离线观察同一套客户端和协议：

```bash
npm run serve -- --provider demo --approval read-only
# 页面输入 /files 或 /read README.md
```

Demo 的动作来自固定脚本，不能理解任意自然语言。真实模型的接入方式见 [06 模型接入](06-providers.md)。

连接同一个服务的 CLI：

```bash
npm run dev -- chat --server http://127.0.0.1:4317

# 加入已有会话，ID 可从 Web 会话信息中获取
npm run dev -- chat --server http://127.0.0.1:4317 --session SESSION_ID

# 一次任务，stdout 输出 JSONL 事件
npm run dev -- exec --server http://127.0.0.1:4317 --message '/files' --json
```

模型由服务启动配置提供初值，Web 输入框下方的模型选择器可以为后续回合切换平台和模型。算法模式、shell 开关和工作区由服务启动配置决定。审批策略可通过设置接口更改。普通 `chat/exec` 不加 `--server` 时直接调用本地核心。

## 后台命令与自动续轮

在已启用 shell 的服务上，用支持工具调用的模型打开 Web 或连接服务的 CLI。比如要求“运行 `npm test`，先告诉我测试已经开始，等测试结束后继续分析失败原因”。模型可向 `shell` 提交以下参数。

```json
{"command":"npm test","yield_ms":1000,"timeout_ms":1800000,"on_exit":"resume"}
```

如果测试在第一秒内退出，模型当场收到输出和退出状态。如果仍在执行，工具会先返回 `job_id`、`origin_turn_id`、`status: "running"` 和当前输出。模型可以先答复，测试进程在服务端继续运行。没有人打开会话时，服务也能接收退出事件。

- **原会话正在运行**。模型完成手头的一组工具调用后，在下一次模型请求中收到退出状态、退出码和有限输出。这些是工具观察，审批仍根据用户指令判断。
- **原会话已经结束**。服务带着命令结果为原会话启动新回合，无需等待其他会话结束。用户不需要再发一句“继续”。显式取消或回合失败会暂停该会话的自动续轮。
- **只需要留档**。设置 `on_exit: "record"` 或省略 `on_exit`。随后可让模型调用 `wait_job`，传入 `job_id`、上次的 `cursor` 及 `wait_ms: 0` 查询进度。任务正常退出、非零退出、超时、取消分别显示为 `succeeded`、`failed`、`timed_out`、`cancelled`。
- **停止命令**。模型可调用 `cancel_job`，Web 任务列表可停止运行中的命令。客户端按任务 ID 发送取消请求时，若命令已退出、续轮仍待投递，则会撤销这次投递。取消当前回合会终止该回合启动且仍在运行的后台命令。取消后的命令不会触发自动续轮。

任务结果只投递给所属会话。原会话已通过 `wait_job` 接收过终态时，服务会记下这次交付。查看任务状态不会产生一次模型请求。命令的运行时间由 `timeout_ms` 控制，可跨过原回合结束时刻。直接运行的 CLI 只支持同步 shell，`exec --server` 返回的是它提交的那一轮的结果，后续自动回合可在同一会话查看。[工具参数](04-tools-and-permissions.md#后台-shell-参数) · [进程持有与结果保存](../src/tools/jobs.ts) · [回合调度](../src/server/server.ts)

## 源码边界

```mermaid
flowchart LR
    Web[Web 页面] --> SDK[AgentClient]
    CLI[CLI --server] --> SDK
    IDE[未来 VS Code 扩展] -.-> SDK
    SDK -->|HTTP 命令 / SSE 事件| Server[agent-server]
    Desktop[桌面窗口] -->|私有 IPC| Worker[项目进程]
    Server --> Service[AgentService]
    Worker --> Service
    Service --> Core[runTurn]
    Core --> Runtime[AgentRuntime · 子任务和消息箱]
    Direct[CLI 直接模式] --> Core
    Core --> Model[Provider]
    Core --> Tools[工具 / 审批策略]
    Core --> Journal[SessionStore JSONL]
```

| 入口 | 负责的状态 |
| --- | --- |
| [`web/app.js`](../web/app.js) | 当前页面选中的会话、消息视图、输入草稿、连接状态 |
| [`src/client/client.js`](../src/client/client.js) | 浏览器与 CLI 共用的 HTTP 请求和 SSE 帧解析 |
| [`src/client/remote-turn.ts`](../src/client/remote-turn.ts) | CLI 回合等待、终端审批、取消请求 |
| [`src/server/protocol.ts`](../src/server/protocol.ts) | 跨客户端的数据类型与协议版本 |
| [`src/server/server.ts`](../src/server/server.ts) | 本机 HTTP 路由、静态资源、来源检查和 SSE 传输 |
| [`src/server/agent-service.ts`](../src/server/agent-service.ts) | 会话、执行中的根回合、审批等待、订阅、子任务控制和后台续轮 |
| [`src/runtime/runtime.ts`](../src/runtime/runtime.ts) | 子树注册、并发配额、消息箱、取消与写入调度 |
| [`src/tools/jobs.ts`](../src/tools/jobs.ts) | 按会话持有后台命令、输出游标、完成快照和待投递结果 |
| [`src/core/agent.ts`](../src/core/agent.ts) | 指令、上下文、模型/工具循环、会话日志与回合超时 |

客户端把审批 ID、是否批准和可选的记忆选择交回服务端。服务端核对该待审操作后继续工具调用，Web 和 CLI 共用同一份执行策略。

## 命令、状态与事件

客户端按以下 ID 定位操作对象。

- `session.id`：定位长期会话及 JSONL 历史，绑定工作区与 Provider 身份。
- `turn.id` 定位一次用户提交或后台结果触发的回合。
- `job_id` 定位一个后台 shell 命令，`origin_turn_id` 指向当时启动它的回合。
- `approval.id`：定位一次具体操作的审批，附带所属 `turnId`；不是对某类工具的永久授权。

本机客户端可直接请求 `/api/v1` 下的接口，例如 `curl http://127.0.0.1:4317/api/v1/info`。修改请求使用 `Content-Type: application/json`。下表省略 `/api/v1` 前缀。

| 方法与路径 | 输入 | 返回 / 行为 |
| --- | --- | --- |
| `GET /info` | — | 版本、工作区、provider/model、模式、审批策略、shell 是否启用 |
| `GET /model-selection` | 可选查询参数 `provider` | 当前选择、各平台是否已配置 Key、上次使用的模型。指定平台时附该平台的模型目录 |
| `POST /model-selection/catalog` | `{ provider, apiKey }` | 用新输入的 Key 试读模型目录 |
| `POST /model-selection` | `{ provider, model, apiKey? }` | 保存平台、模型和可选的新 Key，下一回合使用所选模型 |
| `GET /extensions` | — | 技能与插件清单、已解析的 Hook 及其来源、受支持的本地 MCP 服务名和加载诊断。查询不会执行 Hook 或启动 MCP 进程 |
| `GET /settings` | — | 审批模式、推理强度、两个时限（毫秒）、窗口配置、压缩比例和生效预算 |
| `POST /settings` | 可单独提交 `approval` 或 `reasoningEffort`，也可提交两个时限字段、`contextWindowTokens` 和 `contextCompactRatio` | 保存到环境文件，从下一轮生效 |
| `GET /activity` | — | 各活动会话的 ID、运行状态、待审批、待答、输入和后台任务摘要，Web 每 2.5 秒刷新后台状态 |
| `GET /sessions` | — | `{ sessions }`，当前工作区与 Provider 匹配的会话 |
| `GET /archives` | — | 已归档会话列表 |
| `POST /sessions/:id/archive` 或 `/restore` | `{}` | 归档或恢复会话 |
| `POST /sessions/:id/delete` | `{"confirm":true}` | 永久删除会话记录，保留项目文件 |
| `POST /images` | `{"path":"logo.png"}` | 读取工作区内不超过 10 MB 的普通图片并返回预览数据 |
| `POST /sessions` | `{}` | `{ session }`，创建并持久化一个空会话 |
| `GET /sessions/:id` | — | `SessionSnapshot`：会话、可见事件、回合状态、待审批项、待回答的问题、待发消息与后台命令列表 `jobs` |
| `GET /sessions/:id/events` | — | SSE：先发送完整快照，随后发送事件与状态变化 |
| `POST /sessions/:id/turns` | `{ "message": "..." }` | HTTP 202 与 `{ turn }`，后台开始执行 |
| `POST /sessions/:id/turns/:turnId/cancel` | `{}` | 请求取消，最终状态通过事件流确认 |
| `POST /sessions/:id/agents/actions` | `{ turnId, agentId, action, message? }` | 运行中的根回合支持 `send`、`followup`、`interrupt`。旧回合或其他会话的 Agent ID 返回 `409`，见[消息箱协议](14-agent-runtime.md) |
| `POST /sessions/:id/jobs/:jobId/cancel` | `{}` | 停止本会话的运行中命令，或撤销尚待投递的退出结果。已处理或不存在返回 `409` |
| `POST /sessions/:id/inputs` | `{ turnId, kind: "steer" \| "follow_up", message }` | 将消息加入当前回合的待发队列 |
| `POST /sessions/:id/inputs/:inputId/remove` | `{}` | 移除还未送达的消息 |
| `POST /sessions/:id/inputs/resume` | `{}` | 空闲时启动第一条暂停的 follow-up |
| `POST /sessions/:id/questions/:questionId` | `{ answers }`，按题目顺序传入回答数组，或用 `null` 跳过整组 | 返回 `{ ok: true }`。无效回答返回 `400` 并保留问题，重复或过期提交返回 `409` |
| `POST /sessions/:id/approvals/:approvalId` | `{ "approved": true }`，可选 `"remember": true` | `false` 拒绝。只有待审项含服务端生成的 `commandPrefix` 且用户批准时才能记住 |

`202` 只表示接受了任务，不能当作完成。回合状态为 `running`、`completed`、`cancelled` 或 `failed`。拒绝某个工具审批会作为工具结果反馈给模型；它不必然使整个回合失败。

同一服务允许多会话并行，各自可分派子 Agent。对正在执行的同一会话重复启动根回合返回 `409 turn_busy`。已交还句柄的后台命令可以与后续模型回合同时运行。重复审批、已经取消的审批以及已结束回合的取消请求也会返回 `409`；客户端应刷新状态，而不是继续操作旧卡片。

```mermaid
sequenceDiagram
    participant C as Web / CLI
    participant S as agent-server
    participant A as runTurn / ToolRegistry
    C->>S: 订阅会话事件
    S-->>C: snapshot：历史 + 当前回合 + 待审批项
    C->>S: POST turns：用户任务
    S-->>C: 202：turn.id
    S->>A: runTurn(message, signal)
    A-->>S: 模型消息 / 工具事件
    S-->>C: event 帧
    A->>S: approve(preview, signal)
    S-->>C: state：待审批项及 approval.id
    C->>S: POST approval：同意或拒绝
    S-->>A: resolve approval Promise
    A-->>S: 继续执行、完成或失败
    S-->>C: state：回合终态
```

SSE 的 `data:` 是 `ServerFrame` JSON。`snapshot` 替换客户端完整视图，`event` 追加一条可见运行事件，`state` 更新回合、待审批和待发消息列表，`jobs` 更新该会话的后台命令列表。`event` 帧携带 `sessionId` 和 `turnId`；即使任务完成先于提交请求的 HTTP 确认、另一个客户端又启动了后续回合，CLI 仍能按回合 ID 取回自己的结果。工具调用与结果继续使用核心的 `toolCalls[].id` / `toolCallId` 配对。

待审批界面以快照或 `state.approvals` 为准，不能把历史 `approval.request` 重新显示成可操作卡片。连接同一服务的本机客户端都可回复，第一次有效回复结束等待，其他客户端的旧回复会被拒绝。

运行中可以按 Enter 或点「调整当前任务」发送 steer。正在进行的模型请求和整组工具先结束，随后把新指令作为用户消息写入当前回合，交给下一次模型请求。调整沿用当前回合的步数与时限，步数用尽时待发区会显示「未送达」。

点击「排到下一轮」可追加 follow-up。当前回合成功且 steer 已送达后，服务按入队顺序调用 `runTurn`，每条都有自己的回合 ID 和预算。失败或停止会暂停后续任务，可以用「继续队列」恢复。待发消息可以移除，保存在服务进程内存中，页面刷新会恢复，服务重启会清空。Web 页面和 SDK 提供这些操作。

## 重连与进程恢复

页面断开连接只移除订阅，回合仍由服务端执行。重新订阅时，服务端发送新的完整快照，页面据此恢复历史、运行状态和审批卡片。客户端收到快照应替换已有视图，不能再追加一次历史。

等待审批也计入原有回合总超时；关闭页面不会暂停计时。终端 `Ctrl+C` 则是显式取消当前回合的操作。

当前采用完整快照重连，没有实现按游标补发、事件恰好一次投递或提交任务的幂等键。提交请求发生网络错误时，任务可能已经被接受；应先查看会话状态，避免直接自动重试并重复运行任务。共享 SDK 不会自动重试任务提交。

Web 可随时查看并处理运行中的会话；当前 CLI 适配器在提交自己的回合时订阅事件，断线后会报错，不自动重连或接管其他客户端已有的审批。后续可在 SDK 上增加独立的 CLI 观察/接管命令。

同一服务仍在运行时，切换或重连会话可通过 `snapshot.draft` 恢复根回合正在生成的回答与思考摘要。子任务的临时文字以 `agent.delta` 追加在快照事件末尾。`model.delta` 和 `agent.delta` 只存于内存，完整消息和 `agent.progress` 负责历史回放。失败或取消会清除未提交的文字。仅返回完整 JSON 的兼容服务在响应完成时一次展示。

模型接口返回可见思考文本或 Responses 公开的 `summary_text` 时，页面会在对应的回答或工具调用前显示可折叠的“模型思考”。只展示供应商返回的可见内容，缺省时不生成思考卡片。流式思考默认展开，可在生成期间折叠；完整消息到达后接替临时块，保留展开选择，避免重复显示。历史内容随会话快照恢复，展开状态在当前页面切换会话后重置。页面按动画帧合并增量渲染。

正常停止服务会取消它持有的后台进程和活动回合，并释放审批等待。后台命令的快照按工作区及会话保存在 `<home>/shell-jobs/`。重启后可以读取已保存的终态和输出。如果服务异常退出，仍显示运行中的旧快照会被读作 `unknown`，需要先核实实际结果。重启时不会按旧 PID 接管进程、重跑命令或补发原服务的自动续轮。重新启动后可以读取会话历史，但不会恢复原进程中的 Promise、审批 ID 或继续执行旧任务。没有终态的旧回合显示为中断；发送新任务时，已有 `replay` 逻辑仍将缺失工具结果处理为未知，不自动重跑副作用。

## 本机服务的边界

服务仅绑定 `127.0.0.1`，检查 Host 并拒绝跨来源请求。静态资源采用固定列表，不会把整个工作区变成文件服务器。`/info` 不返回模型密钥；发送给客户端的消息包含模型返回的 `reasoningContent` 文本，但移除原始 `responseItems` 和系统指令快照，不展示加密推理状态。模型恢复仍使用服务端的完整日志。

任何能访问该端口的本机进程都可以提交任务和回复审批。工具按服务启动时选择的策略执行，启用的 shell 以当前系统用户身份运行。每个服务实例同时只执行一个回合。

## 后续接 VS Code

扩展的第一步是作为另一个客户端：在 extension host 内使用 `AgentClient`，把状态转给 Webview，接收用户输入、审批和取消动作。工作区由服务器选择，扩展无需再实现模型循环、存储和工具执行。

之后再按需求补充服务启动/发现与退出管理、多工作区路由、协议能力协商、选区/文件引用、编辑器跳转和 diff 视图。若需要网络不稳定环境或跨机器运行，还应单独设计提交幂等、事件游标及身份权限。它们都是后续工作，当前 Web 和 CLI 接口不代表这些扩展已完成。

## 向用户提问

模型调用 [`ask_user_question`](../src/tools/questions.ts) 时，根 Agent 暂停当前工具调用。每组有 1–4 道题，每题可省略 `options` 接受纯文本，或提供 2–6 个不同选项。`multiSelect` 默认为 `false`。客户端从快照和 `state` 帧的 `questions` 读取待答请求，每项包含 `id`、`turnId` 和题目数组 `questions`。字段缺省表示当前没有待答请求。服务进程仍在运行时，客户端重新连接可找回问题。

在 Demo 模式发送 `/ask`，再用界面回答，或通过 `AgentClient` 提交同样的三项数据。

```js
const [request] = (await client.session(sessionId)).questions ?? [];
if (request) await client.answerQuestion(sessionId, request.id, [
  { selected: ['中文'] },
  { selected: ['代码', '测试'], text: '补充运行示例' },
  { selected: [], text: '兼容 macOS' },
]);
```

`selected` 保存原始选项标签。单选题可以改填文字，多选题允许同时补充文字，每题文字最多 1000 个字符。服务端仅接受本会话尚未处理的问题 ID。回答以工具结果进入模型上下文和会话历史，不能批准文件修改或命令。传 `null` 会让模型收到 `{ cancelled: true }`。停止回合、整轮超时或关闭服务会撤销等待，旧 ID 随即失效。

交互式 CLI 输入 `/skip` 可跳过整组，非交互 CLI 自动跳过。嵌入 `runTurn` 时传 `askUser(questions, signal)` 提供交互，未传时不注册该工具。子 Agent 和后台命令触发的续轮不直接发起提问。

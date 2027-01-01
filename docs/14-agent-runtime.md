# 14 · Agent Runtime、子任务与消息箱

在桌面端打开一个项目，用「离线 Demo」发送 `/agents`。主 Agent 分派「文件清单」和「待办搜索」，随后给搜索 Agent 留言，让它先查 TODO，再沿用原历史补查 FIXME。点击子 Agent 卡片可在右侧看执行过程、工具和结果，切到「消息箱」能追踪每次投递。随手在临时项目的任意文件中各写一行 TODO、FIXME，就能用真实路径和行号核对结果。Web 和 CLI 的 Demo 也支持这条命令。

![桌面端在计算器示例中运行两个子任务，并汇总真实文件和匹配行号。](design/kraken-desktop-agents.png)

## 运行时归属

每个工作区的 [AgentService](../src/server/agent-service.ts) 允许多个会话并行，每个会话一次只接受一个根回合。每个根回合创建一棵 [AgentRuntime](../src/runtime/runtime.ts) 管理的任务树。每个子 Agent 都复用 [runTurn](../src/core/agent.ts)，有自己的模型请求、上下文窗口、工具注册表、停止信号和会话日志。子 Agent 运行在同一个项目进程内，共享工作区。直接 CLI 也从 `runTurn` 进入同一套逻辑。

```mermaid
flowchart TD
    D[Desktop · 私有 IPC] --> S[AgentService]
    W[Web 和远程 CLI · HTTP / SSE] --> S
    S --> R[根回合 runTurn]
    R --> T[AgentRuntime · 注册表、预算、取消和写入队列]
    T --> A[explorer · 文件清单]
    T --> B[explorer · 待办搜索]
    R <--> M[Mailbox · 按收件人排队]
    A <--> M
    B <--> M
    M --> J[根日志 · 投递与回执]
    T --> J
    A --> L1[子日志 A]
    B --> L2[子日志 B]
    J --> V[事件投影 · 任务树、消息箱和审阅]
```

| 标识 | 生命周期和用途 |
| --- | --- |
| 根 `sessionId` | 会话隔离边界。根日志位于 `<home>/sessions/<sessionId>.jsonl` |
| 根 `turnId` | 客户端提交操作时须与正在执行的根回合匹配。旧卡片只读 |
| `agentId` | 子 Agent 的稳定 UUID。私有日志位于 `<home>/agents/<sessionId>/sessions/<agentId>.jsonl`，不占用根会话列表 |
| `path` | 人可读地址，如 `/root/review/tests`。同级名称唯一，关闭后可复用名称，旧 UUID 失效 |
| 子 `turnId` | 每次唤醒生成新的执行 ID。工具按 Agent、执行 ID 和 `callId` 关联 |
| `mailId` | 一次投递的 UUID。收件人写完消息检查点后，根日志追加对应回执 |

根任务会给新 Agent 一条自足的任务说明。子任务读取同一项目的目录指令，将可见输出、工具调用和返回、已写入路径、状态和指定消息投影到客户端。主模型的上下文仅通过消息箱接收子任务报告，界面的执行记录不会作为新提示追加。子模型的完整输入、原始响应和私有推理数据留在子日志。各子任务自行选择工具，Demo 使用预设决策，接入工具调用模型后由模型决定何时分工。

## 七个协作工具

[工具适配器](../src/runtime/tools.ts) 校验参数并准备预览，运行时再检查地址、所属关系、角色和预算。

| 工具 | 行为 |
| --- | --- |
| `spawn_agent({name, task, role?})` | 同步占用名额并返回地址，异步启动。默认只读 `explorer`，也可选择 `worker` |
| `list_agents({})` | 查看当前会话的注册表，包括空闲节点。较长的任务和结果只显示摘要 |
| `send_message({target, message})` | 投递普通消息。同树可相互留言，空闲者保持空闲 |
| `followup_task({target, message})` | 祖先可唤醒后代，沿用原私有历史。在运行中则加入收件箱。若到达时刚好错过最后一次取信，结束后补启一次。唤醒孙节点要求其父节点仍在运行 |
| `wait_agent({timeout_ms?})` | 等待本节点收到消息、被调整或超时。默认 30 秒，最大 300 秒。超时保留子任务 |
| `interrupt_agent({target})` | 取消目标和仍在运行的后代，撤下相关待审批项。保留节点供后续唤醒 |
| `close_agent({target})` | 关闭整棵子树并释放名字和名额，历史仍可审阅 |

模型可以在一次响应中给出多个 `spawn_agent`。同一模型回复里的工具仍按声明顺序执行，分派动作只等注册完成，子模型可以并发。父 Agent 提前给出文本时，如果仍有子任务，执行循环会等候来信。子任务中途提问也能唤醒父级，避免父子互相等待。父级读到报告后再生成汇总。用户调整当前根任务会中断等待，包括调整先于 `wait_agent` 到达的情况。

## 收件箱与恢复

1. [Mailbox](../src/runtime/mailbox.ts) 生成结构化邮件，先持久化 `agent.mail`，再按收件人排队并通知等待者。等待本身不消费邮件。
2. `task` 启动独立回合，`message` 是普通协作消息。每次子执行完成时，控制器向直接父级投递 `result`、`error` 或 `cancelled`。整树退出时停止启动新工作。
3. [参考循环](../src/learning/reference.ts) 和 [练习循环](../src/learning/exercises.ts) 在首个模型请求前、整组工具结果之后和最终返回前检查消息。普通来信作为带来源标识的观察追加，保持工具声明和结果连续。它不提供用户授权，也不会成为新的人工输入气泡。
4. 收件人的 `message` 检查点写入后，根日志才记 `agent.received`。「已收」表示进入收件人历史，处理结论请看后续结果。重开时按日志顺序重建队列，若检查点落盘后回执缺失，根会话按自身记录去重，子会话在再次打开时核对私有日志补回执。
5. 重启可读历史和继续投递。遗留的运行状态会标记中断，未完成工具按结果未知处理。崩溃后若有遗留的会话锁，先按[排错文档](07-debugging.md)核对进程归属。进程内的活动调用、审批等待和外部副作用无法从日志重建，跨日志写入也没有事务保证。

## 资源与权限

- 每个根回合最多同时运行 4 个子 Agent，最多分派或唤醒 12 次，共用 48 个子模型步骤。每次子执行最多 12 步，且受根配置上限和根回合剩余时限约束。根为第 0 层，最多向下两层。一棵树最多保留 16 个未关闭节点。
- 一封消息最多 8,000 个字符，结果摘要最多 4,000 个字符。每个收件人最多积压 32 封普通消息。任务和终态报告保留投递通道。取消根回合会向下传播，随后等待各分支退出。
- `explorer` 禁止写文件和执行命令，也不能派生可写节点。根为只读时禁止新建可写节点，已有 `worker` 被唤醒后同样遵守新的只读限制。
- `worker` 写入和命令执行逐次人工审批，命令还要求根已启用 shell。审批中展示 Agent 路径。子任务不继承自动批准、已记住的命令前缀、插件、Hook、MCP 或后台任务控制权。
- 同一棵树的补丁和前台 shell 从准备到执行共享写入队列。阻塞在队列里的任务可单独取消。工作目录仍然共享，后台进程和外部编辑器可以并行改动文件。需要文件级隔离时使用独立 worktree。shell 拥有本机用户权限。

## 客户端与测试

[Desktop](../desktop/renderer/AgentCard.tsx) 和 [Web](../web/agents.js) 从 `agent.state`、`agent.tool`、`agent.mail`、`agent.received` 及 `files.changed` 还原视图。主日志包含快照重建需要的事件。运行期间可给子任务留言、唤醒空闲节点、停止正在执行的分支。审批始终以当前 `state.approvals` 为准。

点击任务树里的子 Agent 卡片即可在右侧跟随输出。展开工具可看参数、返回和执行状态。面板按子 Agent 和执行轮次区分同名工具，向上滚动可暂停跟随。切回历史会话可重新查看已提交的记录。

![本地测试接口分段返回子任务结果，右侧展开工具参数](design/kraken-agent-stream.png)

[共享执行记录](../src/client/agent-trace.js) 按子任务的 `agentId` 和 `turnId` 消费事件。`agent.delta` 合并尚未提交的文字，`agent.progress` 记录模型步骤、完整可见回复、工具调用参数和结果。完整消息到达后接替增量。服务进程仍在运行时，重新订阅可以恢复尚未结束的输出。旧版日志里没有的增量和参数无法补回。

桌面使用 `window.kraken.agentAction`。Web 由 [AgentClient](../src/client/client.js) 向 `POST /api/v1/sessions/:id/agents/actions` 发送 `{ turnId, agentId, action, message? }`。操作为 `send`、`followup` 或 `interrupt`。服务端校验根回合和会话归属。历史记录可读，已结束的根回合不接受新操作。

```bash
node --import tsx --test tests/{mailbox,agent-runtime,runtime-tools,agent-controls,agent-trace,web-agents}.test.ts
npm run desktop:verify
```

第一组覆盖消息排队、崩溃恢复、树预算、权限、审批取消、等待与续轮。第二组在隔离的临时项目里启动 Electron，验证真实读写、拒绝写入、重载，并用本机模拟的兼容模型服务驱动发信、唤醒、审批和中断。测试不需要外部模型密钥。

## 与 Codex 源码的对应关系

这部分对照 OpenAI Codex 的固定快照 [f8cc658d](https://github.com/openai/codex/tree/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/agent/control)，与[早期源码导读](02-codex-reference.md)使用的版本不同。

| 上游入口 | Kraken 的实现取舍 |
| --- | --- |
| [LocalAgentRuntime](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/agent/control/runtime.rs#L224-L275) | 注册表、配额、消息箱和关闭动作归同一棵树所有。Kraken 用每根回合的内存控制器和会话日志重建状态 |
| [Mailbox](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/agent/control/mailbox.rs#L15-L106) 与 [Delivery](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/agent/control/delivery.rs) | 区分通知和消费，以及只投递与触发新回合。Kraken 增加 JSONL 回执和可回放的客户端消息箱 |
| [多 Agent V2 工具](https://github.com/openai/codex/tree/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/tools/handlers/multi_agents_v2) 与 [Completion](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/agent/control/completion.rs#L30-L138) | 采用 V2 风格的控制器自动回报结果。Kraken 保留自己的 TypeScript 工具与通信协议，未实现上游 app-server 协议兼容或全部 V3 行为 |

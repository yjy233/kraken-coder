# kraken-coder

一个以 **Codex 开源实现为参考的 Coding Agent 教学项目**，沿用 `my-hermes` 的学习方式：可运行的外围框架、独立的学习算法与参考实现、中文逐阶段教程，以及不需要密钥的离线验收。

使用 **TypeScript + Node.js 24+**，技能元数据通过 `yaml` 解析。重点是读懂“用户任务 → 模型决策 → 工具审批与执行 → 观察结果 → 修改代码 → 测试 → 会话恢复”的完整链路。它是独立实现，不需要安装 Codex，也不调用本机 Codex CLI。

## 五分钟运行

```bash
npm install
npm run demo -- --trace
npm run check -- --all --mode reference
npm run check -- --all --mode learner
npm run verify
```

`demo` 创建并打印一个临时项目，实际执行以下步骤：

1. 读取 `AGENTS.md` 和存在 bug 的 `calculator.js`。
2. 运行三个测试，得到退出码 `1`。
3. 用 `apply_patch` 把 `return a - b` 改成 `return a + b`。
4. 再次运行测试，得到退出码 `0`。
5. 完成计划，把消息、工具调用与事件保存到 JSONL。

临时项目会保留，便于查看修改和日志；验收与自动化测试产生的临时文件会清理。Demo 使用确定性脚本，**不是语言模型**；`demo/check` 不读取线上配置、不调用在线模型。`demo` 仅在它刚创建的项目内运行固定命令，自动启用 shell 与 `full-auto`。

## 独立桌面客户端

Kraken Desktop 使用 Electron 自带的 Chromium、React 和 Node.js。打开本地目录后即可工作，无需启动 HTTP 服务。首次运行使用离线 Demo，默认写入前询问、关闭 shell。

在仓库根目录执行以下命令。开发和打包需要 Node.js 24+，首次安装会下载 Electron。

```bash
npm ci
npm --prefix desktop ci
npm run desktop
# 在 macOS 上生成 Apple Silicon 本地应用
npm run desktop:package
```

双击 `desktop/release/Kraken Desktop-darwin-arm64/Kraken Desktop.app` 即可独立运行。打包脚本仅做本地临时签名，尚未通过 Apple 公证。项目测试所需的 Git、Node.js 等工具仍由本机提供。

输入 `/` 查看命令。用 `/model` 选择 OpenRouter，首次选择时预填 `deepseek/deepseek-v4.1-flash-1214`。点击输入框右下方的**上下文窗口**，或输入 `/context`，在第一条消息前就能选自动识别、32K 至 1M 预设或自定义 token 数。在线模型还可设置推理强度。悬停查看最近一次请求的输入、输出和压缩阈值。见[用量与压缩规则](docs/05-sessions-and-context.md#l4-的预算)。

- 输入 `/usage`，或点击桌面输入框下方、Web 顶栏的用量摘要，查看[会话费用和缓存命中](docs/05-sessions-and-context.md#会话费用和缓存命中)。可切换整个会话、本轮和最近请求。
- `/goal 修复失败的测试并验证` 启动目标，`/pause` 暂停，`/resume` 继续。主 Agent 每轮默认最多请求模型 2,000 次，连续 10 分钟无模型输出才触发空闲超时。
- 点击侧栏「定时任务」或输入 `/schedule`，可安排单次、固定间隔、每天或每周运行。每次执行都会新建会话。请保持客户端运行，详见[定时任务](docs/13-desktop-architecture.md#定时任务)。
- `/browser` 打开内置浏览器，`/chrome` 打开独立的外部 Chrome。受控标签页的标题带 `🔵 Kraken ·` 前缀。两者在完全权限下均可连续操作，只读模式禁止模型操作，其他模式逐次确认。
- `/archive` 归档会话，`/restore` 恢复，`/delete` 确认后永久删除。Web 端也可通过会话菜单管理。
- 同一项目可以同时运行多个会话。点击「新建会话」发起第二个任务，侧栏分别显示运行和待审批状态。停止一条会话不会中断其他会话。并发任务共享项目文件。
- 点击「打开画布」或在在线会话输入 `/canvas`，可本地预览列表、地图、图集、图表、表格、组合卡片和 Obsidian `.canvas` 文件。见 [Canvas 语法与示例](docs/16-canvas.md)。
- 离线 Demo 可试 `/canvas` 和 `/image logo.png`。在线模型可调用 `render_canvas`、`show_image`，也可用 Markdown 引用图片。点击 HTML 画布中的原文链接，桌面端在右侧浏览器打开，Web 在新标签页打开。[画布与图片](docs/13-desktop-architecture.md#canvas-与图片)

在 Demo 模式发送 **`/ask`**，即可在桌面端、Web 或交互式 CLI 体验单选、多选和文字回答。接入真实模型后，模型可以调用 `ask_user_question` 澄清需求，提交后会继续当前回合。跳过问题会告知模型你没有回答，停止任务则会取消整个回合。回答会写入会话并发给模型，请勿填写密钥。详见[提问协议](docs/10-agent-server.md#向用户提问)。

离线 Demo 中，选择「打开项目」后发送 **`/agents`**，可看到两个子 Agent 并行列文件、搜索 TODO，并唤醒同一个搜索 Agent 补查 FIXME。点击任务树中的子 Agent 卡片，在右侧逐轮查看实时输出、工具参数、返回值和结果。消息箱显示投递和回执。

在项目设置（`⌘,`）中选择「全局默认」可让新项目共用模型和密钥，选择「项目独立」可单独覆盖。旧项目保留原配置，工具权限按项目设置。桌面不自动导入项目的 `.env`。详见[全局模型设置](docs/13-desktop-architecture.md#全局默认模型与项目独立配置)和[子 Agent 运行时](docs/14-agent-runtime.md)。

## Web 界面与 Agent Server

配置好 `.env` 后，在项目根目录运行：

```bash
npm run serve -- --mode learner --allow-shell
```

在本机浏览器打开 <http://127.0.0.1:4317/>，即可创建会话、聊天、查看工具轨迹、审批补丁/命令和取消任务。服务读取现有模型配置，默认使用 `ask` 审批。离线体验可运行 `npm run serve -- --provider demo --approval read-only`，再在页面输入 `/files`。

CLI 也可以连接这个服务，复用相同会话与执行状态：

```bash
npm run dev -- chat --server http://127.0.0.1:4317
# 使用 --session SESSION_ID 加入已有会话
```

使用支持工具调用的模型时，可以在 Web 或上述 CLI 会话中提交“后台运行 `npm test`，完成后继续分析失败原因”。模型调用 `shell` 时设置 `yield_ms` 和 `on_exit: "resume"`，服务负责保留进程、接收退出结果并续跑原会话。等待期间可以关闭页面，服务需保持运行。[后台命令与自动续轮](docs/10-agent-server.md#后台命令与自动续轮)

模型、工具与会话由服务端管理，Web 和 `CLI --server` 通过同一套 HTTP + SSE 接口交互。协议、重连行为与源码入口见 [Agent Server 与多客户端](docs/10-agent-server.md)。

## 像 my-hermes 一样学习

[`src/learning/exercises.ts`](src/learning/exercises.ts) 是学习入口，六个核心算法都已实现并有中文注释，可以直接调试，也可以自己清空某个函数体重新写。[`reference.ts`](src/learning/reference.ts) 提供独立参考答案。

`--mode learner` 真正使用学习版，**不会在异常时回退到参考答案**。L0～L5 会接入真实运行链路；L6 学习扩展基础设施，两种模式共用。

| 阶段 | 你会学到什么 | 主要阅读位置 | 独立验收 |
| --- | --- | --- | --- |
| L0 | HTTP 响应、工具 schema、调用 ID、推理字段 | `decodeChat`、`providers/` | `npm run check -- --stage 0 --mode learner` |
| L1 | 一轮任务中的模型/工具循环、取消、步数限制 | `runLoop` | `npm run check -- --stage 1 --mode learner` |
| L2 | 参数校验、预览、审批、策略矩阵 | `decide`、`tools/registry.ts` | `npm run check -- --stage 2 --mode learner` |
| L3 | 精确补丁、冲突检测、工作区路径约束 | `replaceText`、`tools/patch.ts` | `npm run check -- --stage 3 --mode learner` |
| L4 | 按完整轮次裁剪上下文、保护工具配对 | `fitContext` | `npm run check -- --stage 4 --mode learner` |
| L5 | 追加日志、恢复、未知执行结果、独占锁 | `replay`、`session/store.ts` | `npm run check -- --stage 5 --mode learner` |
| L6 | 目录指令、按需加载 Skill、计划工具 | `context/instructions.ts`、`tools/builtins.ts` | `npm run check -- --stage 6 --mode learner` |

每个阶段报告具名 case 和错误，失败时退出码为 `1`。阶段 0 使用本机 HTTP 模拟服务器，不需要 API Key。详细推导、断点与改写任务见 [学习路线](docs/03-learning-path.md)。

## 架构

```mermaid
flowchart TD
    Web[Web 页面] --> Server[agent-server / HTTP + SSE]
    Remote[CLI --server] --> Server
    Desktop[Kraken Desktop] -->|私有 IPC| Worker[项目进程]
    Worker --> Service[AgentService]
    Server --> Service
    Service --> Agent[Agent 回合管理]
    Agent --> Tree[AgentRuntime · 子任务和消息箱]
    CLI[CLI 直接模式 / exec / chat] --> Agent
    Agent --> Instructions[AGENTS.md + Skill 元数据]
    Agent --> Loop[L1 模型工具循环]
    Loop --> Context[L4 完整轮次上下文窗口]
    Context --> Provider[Demo / Responses SSE / Compatible]
    Provider --> Loop
    Loop --> Registry[参数校验 → L2 策略 → 预览审批]
    Registry --> Read[读取 / 搜索 / 目录 / Skills]
    Registry --> Patch[L3 精确补丁]
    Registry --> Shell[限时本机 Shell]
    Read --> Loop
    Patch --> Loop
    Shell --> Loop
    Agent --> Journal[JSONL 事件与消息日志]
    Journal --> Replay[L5 恢复与工具配对修复]
    Replay --> Agent
```

## 交互和会话

```bash
npm run dev -- chat --provider demo --approval read-only --session study
# 输入：/files、/read README.md、/search runLoop
# /new 开启新会话；/quit 退出；/help 查看命令；Ctrl+C 取消当前回合，空闲时退出

npm run dev -- exec --provider demo --message '/read package.json' --session study
npm run dev -- sessions
npm run dev -- history study
```

同一个 `--session` 会恢复之前的上下文，默认新命令创建新会话。`--cwd PATH` 指定工作区，`--home PATH` 指定运行数据目录，默认是工作区的 `.kraken-coder/`。可以查看会话 JSONL，但不要把它当成可任意编辑的配置文件。

```bash
npm run dev -- exec --provider demo --message /files --json
```

`--json` 向 stdout 输出 JSONL 事件，适合脚本消费；提示信息走 stderr。Responses 的文本增量用 `model.delta` 事件输出。普通终端模式显示最终答复，`--trace` 在 stderr 显示执行摘要。Web 使用服务端事件流，不依赖解析 CLI 输出。

## 接入真实模型

Web 用户可直接点击输入框下方的模型名称，选择「火山方舟」或「OpenRouter」。首次使用某个平台时填入它的 API Key，读取模型列表，再选模型并保存。也可以手动输入模型 ID 或火山推理接入点 ID。每个平台分别记住自己的 Key 和上次选用的模型，从下一轮起生效。[模型配置与 .env 示例](docs/06-providers.md#火山方舟和-openrouter)

OpenAI Responses：

```dotenv
OPENAI_API_KEY=你的密钥
KRAKEN_MODEL=你的模型ID
```

```bash
npm run dev -- doctor --provider responses
npm run dev -- chat --provider responses --approval ask --allow-shell
# 输入自然语言任务，例如：阅读项目，找到 add 的错误，修复并运行相关测试。
```

兼容 Chat Completions 的服务（包括提供该协议的 Kimi 服务）：

```dotenv
KRAKEN_API_KEY=你的密钥
KRAKEN_BASE_URL=服务的v1根地址
KRAKEN_MODEL=服务支持工具调用的模型ID
```

```bash
npm run dev -- doctor --provider compatible
npm run dev -- chat --provider compatible --approval ask --allow-shell
```

两种密钥独立读取，compatible 不自动使用 `OPENAI_API_KEY`。本地无鉴权服务可不填 `KRAKEN_API_KEY`。默认读取**启动目录**的 `.env`，可用 `--env-file PATH` 改变；已有 shell 环境优先。

`doctor` 只报告配置与密钥是否存在。网络协议已通过本机 mock 回归；2026-11-14，compatible 已通过 Kimi 官方 API 的 `kimi-k3.1-pro` 完成一次真实代码修改任务，实际轨迹与验证结果见 [学习记录](docs/08-learning-progress.md)。Responses 仍未完成线上联调。Responses 保存并回传 reasoning items，遵循 [OpenAI 工具调用协议](https://developers.openai.com/api/docs/guides/function-calling)；实现细节见 [模型接入](docs/06-providers.md)。

## 工具与审批

内置八个工具：`list_files`、`read_file`、`search`、`project_instructions`、`apply_patch`、`shell`、`update_plan`、`read_skill`。

| 策略 | 读取与计划 | 文件补丁 | shell（还需 `--allow-shell`） |
| --- | --- | --- | --- |
| `read-only` | 自动 | 拒绝 | 拒绝 |
| 每次问我 `ask`（默认） | 自动 | 用户确认 | 用户确认 |
| 替我审批 `auto-review` | 自动 | 模型审核 | 模型审核 |
| `workspace-write` | 自动 | 自动 | 逐次确认 |
| 完全权限 `full-auto` | 自动 | 自动 | 自动 |

点击 Web 输入框下方的权限名称即可更改模式，保存后从下一轮生效。也可以在 `.env` 中设置 `KRAKEN_APPROVAL=auto-review`，或用 `--approval auto-review` 启动。替我审批会用当前模型另发一次无工具请求，审核失败或拿不准时转人工。

人工审批展示具体补丁或命令。对支持的命令可选择「此工作区以后允许」，例如记住 `git status` 后，`git status --short` 可以直接运行。非交互 CLI 遇到需要人工确认的操作会拒绝。支持的命令和撤销方式见[工具与权限](docs/04-tools-and-permissions.md#记住命令)。

**这是应用层审批，不是操作系统沙箱。** 文件工具限制在工作区内，并拒绝 `.git`、`.kraken-coder`、真实 `.env`、符号链接和硬链接。开启 shell 后，命令以当前用户身份运行，可访问工作区之外和网络；`cwd` 不是权限隔离。支持 macOS/Linux，暂不支持 Windows shell。边界和补丁格式见 [工具与权限](docs/04-tools-and-permissions.md)。

## AGENTS.md 与 Skills

每轮读取工作区根 `AGENTS.md`。`read_file` 与 `project_instructions` 会返回目标文件从根到所在目录的指令；补丁工具要求新出现或已变化的目录指令先被读取。不会向工作区之外寻找祖先指令，也不实现 `AGENTS.override.md`。

工作区技能放在 `.agents/skills/<name>/SKILL.md`。可通过 `$技能名` 明确选用，也可让模型按需读正文。插件可以打包 Skills、生命周期 Hooks 和本地 MCP 工具。试用内置示例：

```bash
npm run dev -- plugins --plugin ./examples/plugins/team-qa
npm run serve -- --plugin ./examples/plugins/team-qa --allow-shell
```

桌面端点击输入框下方的「扩展」，或用 `/skills` 选择技能、`/plugins` 管理本地插件。点击「添加本地插件」，选择 [team-qa](examples/plugins/team-qa) 目录并确认信任。在线会话输入 `$team-qa:review 请核对测试证据`，离线 Demo 可用 `/skill team-qa:review` 查看技能正文。只有命令 Hook 和本地 MCP 需要另行开启 Shell 并遵守项目审批策略。详情见[桌面扩展](docs/13-desktop-architecture.md#技能与本地插件)。

Web 输入框点击「扩展」即可选择 `team-qa:review`。常驻配置、Hook 事件和 MCP 文件示例见 [Skills 与本地插件](docs/04-tools-and-permissions.md#skills-与本地插件)。

## 开发与调试

```bash
npm run typecheck
npm test
npm run build
node dist/cli.js demo --mode learner
node --inspect-brk --import tsx src/cli.ts check --stage 1 --mode learner
```

VS Code 按 F5 可选择阶段验收、完整演示或只读聊天；原先残留的扩展调试入口已替换为实际可运行的 Node 调试配置。

`npm run verify` 包含类型检查、回归测试、两份算法的全部阶段验收和构建。CI 配置在 macOS/Linux 的 Node 24 环境执行相同命令。

```text
src/
  cli.ts                 终端、配置选择、审批、取消
  server/                本机 HTTP + SSE、会话/回合/审批协议
  client/                浏览器与 CLI 共用 SDK、远程回合适配
  core/                  协议类型、验证、单回合编排
  providers/             Demo、Chat Completions、Responses、SSE
  tools/                 注册表、文件边界、补丁、本机命令
  context/               目录指令、Skill 索引、提示词
  session/               JSONL 日志、独占锁、读取
  learning/              独立的 learner / reference 算法
  lab.ts                 L0～L6 离线阶段验收
  demo-project.ts        临时练习项目生成器
web/                     聊天页面、工具轨迹、审批与连接状态
```

## 教学取舍

本项目完整实现上述学习范围，并提供自己的本机 Agent Server 与 桌面、Web 和 CLI 客户端。Codex 上游更广泛的工程功能——原生 TUI、上游 app-server 协议兼容、OAuth 登录、OS 沙箱、远端 compaction、插件市场、远程 MCP、PTY 长任务——不在这个版本内。L4 通过整轮裁剪、缩短工具输出和本地摘要控制上下文。Agent Server 支持有时限的非交互式后台命令和完成后自动续轮，直接 CLI 保留同步 shell。服务重启后可查历史状态。多文件补丁先做全量预检，但不提供跨文件崩溃事务。

上游参考固定为 openai/codex 的提交 `5c3ff1dabf644169f4bd74b215719f381e4fdb3f`；本地 checkout 位置因人而异，文档中以 `$CODEX_REPO` 指代。具体源码路径、对应关系与差异见 [Codex 源码导读](docs/02-codex-reference.md)。

[文档导航](docs/README.md) · [架构](docs/01-architecture.md) · [学习路线](docs/03-learning-path.md) · [工具与权限](docs/04-tools-and-permissions.md) · [会话与上下文](docs/05-sessions-and-context.md) · [模型接入](docs/06-providers.md) · [调试与排错](docs/07-debugging.md) · [Agent Server](docs/10-agent-server.md) · [Eval 与测评结果](eval/README.md)

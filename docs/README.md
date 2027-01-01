# 文档导航

建议先运行根目录的 `npm run demo -- --trace`，看到真实修复发生，再沿以下路线阅读。

| 文档 | 要回答的问题 |
| --- | --- |
| [01 架构](01-architecture.md) | 为什么需要 Agent 外壳、循环、Provider 和工具运行时四层？ |
| [02 Codex 源码导读](02-codex-reference.md) | 教学版每个模块对应本地 Codex 的什么位置？哪些地方做了简化？ |
| [03 学习路线](03-learning-path.md) | L0～L6 如何下断点、改算法、独立验收？ |
| [04 工具与权限](04-tools-and-permissions.md) | 模型提议的 JSON 怎样成为一次受控文件修改？ |
| [05 会话与上下文](05-sessions-and-context.md) | 完整历史、模型窗口、崩溃恢复为什么是不同的问题？ |
| [06 模型接入](06-providers.md) | Responses 与 Chat Completions 怎样归一化？如何处理半截流？ |
| [07 调试与排错](07-debugging.md) | 如何跑完整命令、定位失败、恢复陈旧锁和接入自己的工具？ |
| [08 学习进度与接续说明](08-learning-progress.md) | 已经学过什么、用户有哪些基础、下一次从哪里继续？ |
| [09 Harness 面试问题清单](09-interview-questions.md) | 面试 Coding Agent harness 工程师时，本项目可能被问什么、怎么答？ |
| [10 Agent Server 与多客户端](10-agent-server.md) | Web、CLI 如何共用会话、审批与执行，后续怎样接入 VS Code？ |
| [11 长任务运行验收](11-long-task-validation.md) | 怎样独立判定一轮是否交付，已有实测覆盖多长时间？ |
| [12 长期记忆设计](12-long-term-memory-design.md) | 对照 Codex V2，哪些数据进 SQLite，新会话怎样找到旧结论？ |
| [13 Kraken Desktop 独立桌面端](13-desktop-architecture.md) | 桌面应用怎样自行启动 Agent、管理多个项目，并在关窗后继续执行任务？ |
| [14 Agent Runtime 与消息箱](14-agent-runtime.md) | 如何分派独立子任务、投递消息、恢复历史和中断执行？ |
| [15 用 SWE-bench 失败案例优化 Harness](15-harness-badcases.md) | 怎样从一轮评测定位共同故障，再区分机制改善和解题率提升？ |
| [16 Canvas 卡片与 Obsidian 画布](16-canvas.md) | 如何预览列表、地图和图集，导入 JSON Canvas 并组合多种卡片？ |

所有阶段默认离线；文档中的在线聊天命令只有在读者主动执行时才访问配置的模型服务。

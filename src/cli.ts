#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaults, loadConfig, loadEnv, MAX_STEPS, type Config } from './config.js';
import { apiKeyForConfig, isModelProvider } from './providers/profiles.js';
import { runTurn } from './core/agent.js';
import { errorText } from './core/validation.js';
import type { Emit, Mode } from './core/types.js';
import { createDemoProject } from './demo-project.js';
import { listSessions, readSession } from './session/store.js';
import { runChecks } from './lab.js';
import { extensionInventory } from './extensions/inventory.js';
import { startAgentServer } from './server/server.js';
import { AgentClient } from './client/client.js';
import { runRemoteTurn } from './client/remote-turn.js';
import { terminalPrompts } from './client/terminal-prompts.js';

const help = `kraken-coder — Codex 风格 Coding Agent 教学项目（Node.js 24+）

  demo                          在临时项目中实际复现、修复、验证 bug（离线）
  check --all                   离线验收 L0～L6；支持 --stage 0..6 --mode learner
  chat                          交互聊天；/new /quit /help 为客户端命令，Ctrl+C 取消当前回合
  serve                         启动本机 agent-server 与 Web 界面（默认端口 4317）
  exec --message TEXT           执行一次用户回合（chat --message 等价）
  sessions                      列出本地会话
  history SESSION_ID            输出持久化 JSONL 轨迹
  skills                        列出工作区、个人目录和插件提供的技能
  plugins                       列出配置的插件、Hook 事件与 MCP 服务
  hooks                         列出已加载的 Hook、事件及来源
  init                          创建无密钥的本地配置，保留已有文件
  doctor                        查看生效配置与密钥是否配置，不访问网络

  --cwd PATH                    工具工作区，默认当前目录
  --home PATH                   运行数据目录，默认工作区/.kraken-coder
  --plugin PATH                 为本次启动加载本地插件，可重复
  --session ID                  恢复会话，火山方舟和 OpenRouter 支持在同一会话切换模型
  --provider demo|responses|compatible
  --model-provider volcengine|openrouter   选择预设平台，可用 --model 指定该平台的模型
  --model ID --base-url URL      真实模型配置；密钥只从环境读取
  --mode reference|learner       两份独立算法，默认 reference
  --approval ask|auto-review|full-auto|read-only|workspace-write   默认 ask
  --allow-shell                 允许考虑本机 shell（无 OS 沙箱）；仍受审批策略控制
  --max-steps N                 每轮主 Agent 模型请求次数上限，含最终答复（1–${MAX_STEPS}，默认 ${defaults.maxSteps}）
  --context-chars N             字符预算
  --context-window-tokens N|auto    手动模型窗口，auto 为自动探测，0 为字符预算
  --context-compact-ratio N         压缩比例（0.1–0.95，默认 0.8）
  --effort auto|low|medium|high|xhigh|max    模型推理强度，默认由服务商决定
  --request-timeout-ms N         模型连续无输出时限，默认 600000 毫秒
  --turn-timeout-ms N            整轮任务时限，默认 3 小时
  --env-file PATH                .env 文件；已有 shell 环境优先
  --port N                       serve 监听端口，固定绑定 127.0.0.1
  --server URL                   聊天、会话、诊断及扩展查询连接已有本机服务
  --json                        stdout 输出 JSONL 事件；非交互时自动拒绝审批、跳过提问
  --trace --debug                stderr 事件摘要 / 错误栈

DemoProvider 支持 /ask（单选、多选、文字回答）、/agents、/files、/read PATH、/search TEXT、/skill NAME、示例项目的 /fix。
真实自然语言编程需要配置模型。shell 可访问整台机器，cwd 不是权限边界。
`;
async function main(): Promise<void> {
  const { values: flags, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    help: { type: 'boolean', short: 'h' }, trace: { type: 'boolean' }, debug: { type: 'boolean' }, json: { type: 'boolean' }, all: { type: 'boolean' },
    'allow-shell': { type: 'boolean' }, cwd: { type: 'string' }, home: { type: 'string' }, session: { type: 'string' }, message: { type: 'string', short: 'm' },
    'model-provider': { type: 'string' }, provider: { type: 'string' }, mode: { type: 'string' }, approval: { type: 'string' }, model: { type: 'string' }, 'base-url': { type: 'string' },
    effort: { type: 'string' }, 'max-steps': { type: 'string' }, 'context-chars': { type: 'string' }, 'request-timeout-ms': { type: 'string' }, 'turn-timeout-ms': { type: 'string' },
    'context-window-tokens': { type: 'string' }, 'context-compact-ratio': { type: 'string' },
    'env-file': { type: 'string' }, plugin: { type: 'string', multiple: true }, stage: { type: 'string' }, port: { type: 'string' }, server: { type: 'string' },
  } });
  const command = positionals[0] ?? 'help';
  if (flags.help || command === 'help') { console.log(help); return; }
  const emit: Emit = event => {
    if (flags.json) console.log(JSON.stringify(event));
    else if (flags.trace && !['message', 'instructions.snapshot', 'model.delta', 'agent.progress', 'agent.delta'].includes(event.type)) console.error(JSON.stringify(event));
  };
  // 教学验收和 demo 永远忽略本地密钥、线上配置，确保可重复、离线。
  if (command === 'check') {
    const mode = flags.mode ?? 'reference';
    if (!['learner', 'reference'].includes(mode)) throw new Error('Invalid mode');
    const stages = flags.stage !== undefined ? [Number(flags.stage)] : [0, 1, 2, 3, 4, 5, 6];
    if (flags.all && flags.stage !== undefined) throw new Error('Use either --all or --stage');
    const report = await runChecks(stages, mode as Mode, emit);
    console.log(JSON.stringify(report, null, flags.json ? 0 : 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === 'demo') {
    const mode = flags.mode ?? 'reference';
    if (!['reference', 'learner'].includes(mode)) throw new Error('Invalid mode');
    const root = await createDemoProject();
    console.error(`演示项目（保留供查看）：${root}`);
    const result = await runTurn({ config: { ...defaults, mode: mode as Mode, approval: 'full-auto' }, workspace: root, home: resolve(root, '.kraken-coder'), session: 'demo', allowShell: true, emit }, '/fix');
    if (!flags.json) console.log(result.answer + '\n轨迹：' + result.journal);
    return;
  }
  if (flags['env-file'] && !existsSync(resolve(flags['env-file']))) throw new Error('Specified --env-file does not exist');
  loadEnv(resolve(flags['env-file'] ?? '.env'));
  if (flags.port !== undefined && command !== 'serve') throw new Error('--port is only supported by serve');
  if (flags.server && !['exec', 'chat', 'sessions', 'doctor', 'skills', 'plugins', 'hooks'].includes(command)) throw new Error('--server supports chat, exec, sessions, doctor, skills, plugins and hooks');
  if (flags.server) {
    for (const key of ['cwd', 'home', 'plugin', 'provider', 'model-provider', 'model', 'mode', 'approval', 'base-url', 'allow-shell', 'effort', 'max-steps', 'context-chars', 'context-window-tokens', 'context-compact-ratio', 'request-timeout-ms', 'turn-timeout-ms'] as const) {
      if (flags[key] !== undefined) throw new Error(`--${key} is owned by the server; set it when starting serve`);
    }
  }
  const remote = flags.server ? new AgentClient(flags.server) : undefined;
  const overrides: Partial<Config> = {};
  if (flags.plugin) overrides.plugins = flags.plugin.map(path => resolve(path));
  const workspace = resolve(flags.cwd ?? '.'), home = resolve(flags.home ?? process.env.KRAKEN_HOME ?? resolve(workspace, '.kraken-coder'));
  if (command === 'sessions') { console.log(JSON.stringify(remote ? await remote.sessions() : listSessions(home), null, 2)); return; }
  if (command === 'history') {
    const id = positionals[1] ?? flags.session;
    if (!id) throw new Error('history requires SESSION_ID');
    for (const r of readSession(home, id)) console.log(JSON.stringify(r));
    return;
  }
  if (command === 'skills' || command === 'plugins' || command === 'hooks') {
    const catalog = remote ? await remote.extensions() : await extensionInventory(workspace, loadConfig(home, { ...overrides, provider: 'demo' }));
    for (const warning of catalog.diagnostics) console.error(warning);
    console.log(JSON.stringify(catalog[command], null, 2)); return;
  }
  if (command === 'init') {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const path = resolve(home, 'config.json');
    if (!existsSync(path)) writeFileSync(path, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`配置：${path}`); return;
  }
  if (!['exec', 'chat', 'doctor', 'serve'].includes(command)) throw new Error(`Unknown command: ${command}`);
  for (const key of ['provider', 'mode', 'approval', 'model'] as const) if (flags[key] !== undefined) Object.assign(overrides, { [key]: flags[key] });
  if (flags['model-provider'] !== undefined) {
    if (!isModelProvider(flags['model-provider'])) throw new Error('--model-provider must be volcengine or openrouter');
    if (flags['base-url'] !== undefined || (flags.provider && flags.provider !== 'compatible')) {
      throw new Error('--model-provider selects a fixed compatible endpoint');
    }
    overrides.modelProvider = flags['model-provider'];
  }
  if (flags['base-url'] !== undefined) overrides.baseUrl = flags['base-url'];
  if (flags.effort !== undefined) overrides.reasoningEffort = flags.effort as Config['reasoningEffort'];
  const windowFlag = flags['context-window-tokens'];
  if (windowFlag !== undefined) overrides.contextWindowTokens = windowFlag === 'auto' ? null : Number(windowFlag);
  else if (flags['context-chars'] !== undefined) overrides.contextWindowTokens = 0;
  if (flags['context-compact-ratio'] !== undefined) overrides.contextCompactRatio = Number(flags['context-compact-ratio']);
  for (const [flag, key] of [['max-steps', 'maxSteps'], ['context-chars', 'contextChars'], ['request-timeout-ms', 'requestTimeoutMs'], ['turn-timeout-ms', 'turnTimeoutMs']] as const) if (flags[flag] !== undefined) overrides[key] = Number(flags[flag]);
  const config = remote ? undefined : loadConfig(home, overrides);
  if (command === 'serve') {
    const port = flags.port === undefined ? 4317 : Number(flags.port);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer between 0 and 65535');
    const server = await startAgentServer({ config: config!, workspace, home, allowShell: flags['allow-shell'], port, envFile: resolve(flags['env-file'] ?? '.env') });
    console.error(`Kraken agent-server\n工作区：${workspace}\nWeb：${server.url}/\nCtrl+C 停止服务。`);
    await new Promise<void>(resolveStopped => {
      const stop = (): void => {
        process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
        void server.close().then(resolveStopped, error => { console.error(errorText(error)); process.exitCode = 1; resolveStopped(); });
      };
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
    });
    return;
  }
  if (command === 'doctor') {
    console.log(JSON.stringify(remote ? await remote.info() : { config, workspace, home, shellEnabled: !!flags['allow-shell'], apiKeyConfigured: !!apiKeyForConfig(config!) }, null, 2)); return;
  }
  if (command === 'exec' && !flags.message) throw new Error('exec requires --message');
  if (!flags.message && (!process.stdin.isTTY || flags.json)) throw new Error('Interactive chat requires a terminal without --json; use exec --message');
  const interactive = process.stdin.isTTY && !flags.json;
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  let session = flags.session ?? (remote ? undefined : randomUUID()), controller = new AbortController();
  let busy = false, quit = false;
  const idle = new AbortController();
  // 忙时只取消当前回合；空闲时退出。close() 不会结束 pending 的 question，必须显式 abort。
  const cancel = (): void => { if (busy) controller.abort(new Error('Cancelled by user')); else { quit = true; idle.abort(); rl?.close(); } };
  process.on('SIGINT', cancel); rl?.on('SIGINT', cancel);
  rl?.once('close', () => { quit = true; idle.abort(); if (busy) controller.abort(new Error('Terminal closed')); });
  const prompts = terminalPrompts(rl && ((prompt, signal) => {
    // Keep previews and choices out of the line readline redraws on every edit.
    const start = prompt.lastIndexOf('\n') + 1;
    if (start) process.stderr.write(prompt.slice(0, start));
    return rl.question(prompt.slice(start), { signal });
  }));
  const oneTurn = async (message: string): Promise<void> => {
    controller = new AbortController(); busy = true;
    try {
      session ??= remote ? (await remote.createSession()).id : randomUUID();
      console.error(`session: ${session}`);
      const answer = remote
        ? await runRemoteTurn({ client: remote, session, message, emit, ...prompts, signal: controller.signal })
        : (await runTurn({ config: config!, workspace, home, session, allowShell: flags['allow-shell'], emit, ...prompts }, message, controller.signal)).answer;
      if (!flags.json) console.log(answer);
    } finally { busy = false; }
  };
  try {
    if (flags.message) await oneTurn(flags.message);
    else while (!quit) {
      let line: string;
      try { line = (await rl!.question('kraken> ', { signal: idle.signal })).trim(); } catch { break; }
      if (line === '/quit') break;
      if (line === '/new') { session = remote ? (await remote.createSession()).id : randomUUID(); console.error(`新会话：${session}`); continue; }
      if (line === '/help') { console.log(help); continue; }
      if (!line) continue;
      try { await oneTurn(line); } catch (error) { console.error(errorText(error)); }
    }
  } finally { process.removeListener('SIGINT', cancel); rl?.close(); }
}
main().catch(error => {
  console.error(process.argv.includes('--debug') ? error : `Error: ${errorText(error)}`);
  process.exitCode = 1;
});

import { randomUUID } from 'node:crypto';
import type { Message, ModelReply, Provider, ToolSpec } from '../core/types.js';
import type { AgentInfo } from '../runtime/types.js';
const call = (name: string, args: unknown): ModelReply => ({ content: '', toolCalls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }] });
export const FIX_PATCH = '*** Begin Patch\n*** Update File: calculator.js\n@@\n export function add(a, b) {\n-  return a - b;\n+  return a + b;\n }\n*** End Patch';

/** Keep bounded evidence in the child's reply, even if the raw tool result would overflow its mailbox. */
function explorerSummary(command: string, content: string): string {
  const { result, error } = JSON.parse(content);
  if (!result) return '工具执行失败，' + error;
  const suffix = [result.truncated && '结果已截断', result.skipped && '跳过 ' + result.skipped + ' 个文件'].filter(Boolean);
  const note = suffix.length ? '（' + suffix.join('，') + '）' : '';
  const examples = (paths: string[]) => paths.length ? '，例如 ' + paths.slice(0, 3).map(p => '`' + p.slice(0, 160).replaceAll('`', '') + '`').join('、') : '';
  if (command === '/files' && Array.isArray(result.files)) {
    return 'list_files 返回 ' + result.files.length + ' 个文件' + examples(result.files) + note;
  }
  if (command.startsWith('/search ') && Array.isArray(result.matches)) {
    const paths = result.matches.map((hit: { path: string; line: number }) => hit.path + ':' + hit.line);
    return 'search 搜索 ' + command.slice(8) + '，返回 ' + paths.length + ' 行匹配' + examples(paths) + note;
  }
  // ToolRegistry replaces an oversized JSON result with a bounded text preview.
  return '工具输出已截断，无法确定总数。' + String(result.text ?? '').slice(0, 200);
}

/** Infer progress from tool receipts and real incoming mail. No timers or process-local demo state. */
function agentDemo(turn: readonly Message[]): ModelReply {
  const names = new Map(turn.flatMap(m => m.toolCalls ?? []).map(c => [c.id, c.name]));
  const receipts = turn.filter(m => m.role === 'tool').map(m => {
    const body = JSON.parse(m.content) as { ok: boolean; error?: string; result?: unknown };
    return { ...body, name: names.get(m.toolCallId!) };
  });
  const failed = receipts.find(r => !r.ok);
  if (failed) return { content: '协作演示停止，' + failed.name + ' 返回错误。' + failed.error };
  const roster = receipts.find(r => r.name === 'list_agents');
  if (!roster) return call('list_agents', {});
  const children = receipts.filter(r => r.name === 'spawn_agent').map(r => r.result as AgentInfo);
  if (!children.length) {
    // Retire only finished demo agents under pressure. Their journals remain inspectable.
    const agents: AgentInfo[] = Array.isArray(roster.result) ? roster.result : [];
    const old = agents.filter(a => a.parentId === 'root' && a.role === 'explorer' &&
      /^(文件清单|待办搜索)(-\d+)?$/.test(a.name) && ['completed', 'failed', 'cancelled'].includes(a.status));
    if (agents.length > 14 && old.length && !receipts.some(r => r.name === 'close_agent')) {
      return { content: '', toolCalls: old.slice(0, 4).map(a => ({
        id: randomUUID(), name: 'close_agent', arguments: JSON.stringify({ target: a.id }),
      })) };
    }
    const tasks = [['文件清单', '/files'], ['待办搜索', '/search TODO']] as const;
    let suffix = '', index = 1;
    while (tasks.some(([name]) => agents.some(a => a.name === name + suffix))) suffix = '-' + ++index;
    return { content: '', toolCalls: tasks.map(([name, task]) => ({
      id: randomUUID(), name: 'spawn_agent', arguments: JSON.stringify({ name: name + suffix, task, role: 'explorer' }),
    })) };
  }
  const [files, search] = children;
  if (!files?.id || !search?.id) return { content: '协作演示停止，子代理启动回执不完整。' };
  const sent = (name: string) => receipts.some(r => r.name === name);
  if (!sent('send_message')) {
    return call('send_message', { target: search.id, message: '只读搜索，请在结果中保留命中文件的路径和行号。' });
  }
  const reports = (id: string) => turn.flatMap(m => {
    const mail = m.agentMail;
    return mail?.from === id && ['result', 'cancelled', 'error'].includes(mail.kind) ? [mail] : [];
  });
  const inventory = reports(files.id), matches = reports(search.id);
  const problem = [...inventory, ...matches].find(m => m.kind !== 'result');
  if (problem) return { content: '协作演示未完成，子代理未能返回结果。' + problem.text };
  const followed = sent('followup_task');
  if (!inventory.length || matches.length < (followed ? 2 : 1)) {
    return call('wait_agent', { timeout_ms: 30_000 });
  }
  if (!followed) return call('followup_task', { target: search.id, message: '/search FIXME' });
  return { content: [
    '两个只读子代理已返回结果，搜索代理又完成了一次补查。',
    '- 文件清单 · ' + inventory[0]!.text,
    '- 首次搜索 · ' + matches[0]!.text,
    '- 补充搜索 · ' + matches[1]!.text,
  ].join('\n') };
}

/** 这是确定性教学脚本，不能理解任意自然语言，也不是实际模型。 */
export class DemoProvider implements Provider {
  name = 'demo:v1';
  async complete(messages: readonly Message[], tools?: ToolSpec[]): Promise<ModelReply> {
    const at = messages.findLastIndex(m => m.role === 'user' && !m.agentMail);
    // Demo commands are single-line; selected skills and hooks may append context underneath.
    const input = (messages[at]?.content ?? '').split(/\r?\n/, 1)[0]!, turn = messages.slice(at + 1);
    if (input === '/agents') {
      if (tools && !tools.some(tool => tool.name === 'spawn_agent')) return { content: '当前入口没有子代理工具，请在启用多代理的会话中运行 /agents。' };
      return agentDemo(turn);
    }
    const results = turn.filter(m => m.role === 'tool');
    const last = results.at(-1);
    if (last && JSON.parse(last.content).ok === false) return { content: `演示停止：${JSON.parse(last.content).error}` };
    if (input.startsWith('/image ')) {
      if (!tools?.some(tool => tool.name === 'show_image')) return { content: '请在桌面端或 Web 会话中查看图片。' };
      return last ? { content: '可点击图片放大查看。' } : call('show_image', { path: input.slice(7).trim() });
    }
    if (input === '/canvas') {
      if (!tools?.some(tool => tool.name === 'render_canvas')) return { content: '请在桌面端或 Web 会话中查看 Canvas。' };
      if (last) return { content: '这张示例图展示了七天的测试通过率，可展开查看或复制 SVG 源码。' };
      return call('render_canvas', {
        title: '测试通过率 · 示例数据', format: 'svg',
        content: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 330" font-family="system-ui,sans-serif">
          <rect width="800" height="330" fill="#f5f8fc"/><text x="40" y="54" font-size="20" fill="#344867">最近七天</text>
          <text x="38" y="114" fill="#132543" font-weight="650" font-size="50">98.4%</text>
          <text x="222" y="106" font-size="18" fill="#15775c">↑ 6.3 个百分点</text>
          <path d="M48 148H752M48 208H752M48 268H752" stroke="#d3ddea" stroke-dasharray="4 5"/>
          <path d="M48 247L165 222L282 235L399 191L516 202L633 165L750 139V268H48Z" fill="#dbe8ff"/>
          <path d="M48 247L165 222L282 235L399 191L516 202L633 165L750 139" fill="none" stroke="#2e63d5" stroke-width="5" stroke-linejoin="round"/>
          <circle cx="750" cy="139" r="7" fill="#2e63d5" stroke="white" stroke-width="3"/>
          ${[...'一二三四五六日'].map((day,i) => '<text x="' + (48 + i * 117) + '" y="302" text-anchor="middle" font-size="16" fill="#566985">周' + day + '</text>').join('')}
        </svg>`,
      });
    }
    if (input === '/ask') {
      if (!tools?.some(tool => tool.name === 'ask_user_question')) return { content: '请在支持交互提问的客户端中运行 /ask。' };
      if (!last) return call('ask_user_question', { questions: [
        { header: '界面语言', question: '界面使用哪种语言？', options: [{ label: '中文' }, { label: 'English' }] },
        { header: '交付内容', question: '需要交付哪些内容？', multiSelect: true, options: [{ label: '代码' }, { label: '测试' }, { label: '文档' }] },
        { header: '补充说明', question: '还有哪些要求？没有可以填写“无”。' },
      ] });
      const result = JSON.parse(last.content).result;
      if (result.cancelled) return { content: '已跳过提问。' };
      return { content: '已收到回答。' + result.answers.map((a: { selected: string[]; text?: string }) =>
        [...a.selected, a.text].filter(Boolean).join('、')).join('；') };
    }
    if (input === '/fix') {
      if (results.length === 3) {
        const baseline = JSON.parse(last!.content).result;
        if (baseline.exitCode !== 1 || baseline.timedOut) return { content: '示例没有复现预期的测试失败；请在 npm run demo 创建的项目中运行。' };
      }
      const steps = [
        () => call('update_plan', { steps: [{ step: '阅读并复现', status: 'in_progress' }, { step: '修改并验证', status: 'pending' }] }),
        () => call('read_file', { path: 'calculator.js' }),
        () => call('shell', { command: 'node --test calculator.test.js' }),
        () => call('apply_patch', { patch: FIX_PATCH }),
        () => call('shell', { command: 'node --test calculator.test.js' }),
        () => call('update_plan', { steps: [{ step: '阅读并复现', status: 'completed' }, { step: '修改并验证', status: 'completed' }] }),
      ];
      if (results.length === 5) {
        const tested = JSON.parse(last!.content).result;
        if (tested.exitCode !== 0 || tested.timedOut) return { content: '修改后的测试未通过，请检查工具轨迹。' };
      }
      return steps[results.length]?.() ?? { content: '已将 add 的减法修复为加法；修改前复现失败，修改后 node --test calculator.test.js 通过。' };
    }
    if (last && (input === '/files' || input.startsWith('/search ')) && messages[at]?.agentInputId) {
      return { content: explorerSummary(input, last.content) };
    }
    if (results.length) return { content: last!.content };
    if (input.startsWith('/read ')) return call('read_file', { path: input.slice(6) });
    if (input.startsWith('/search ')) return call('search', { query: input.slice(8) });
    if (input.startsWith('/skill ')) return call('read_skill', { name: input.slice(7) });
    if (input === '/files') return call('list_files', {});
    return { content: 'Demo 是离线脚本。使用 /agents 体验并行协作，或试试 /files、/read PATH、/search TEXT、/skill NAME。运行 npm run demo 观察完整修复。自然语言编程请选择 responses 或 compatible Provider。' };
  }
}

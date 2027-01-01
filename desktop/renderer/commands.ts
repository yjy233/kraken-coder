import type { ExtensionInventory } from '../shared.js';

const local = [
  ['/goal', '启动目标模式，每次启动或继续最多 5 轮'],
  ['/new', '新建会话'],
  ['/model', '选择平台和模型'],
  ['/context', '设置最大上下文窗口和自动压缩阈值'],
  ['/usage', '查看会话费用、缓存命中率和 token 用量'],
  ['/canvas', '预览 Canvas JSON 或打开 Obsidian 画布'],
  ['/settings', '打开项目设置'],
  ['/schedule', '新建或管理当前项目的定时任务'],
  ['/skills', '查看技能，插入对话或添加本地技能'],
  ['/plugins', '管理本地插件、Hooks 和 MCP'],
  ['/chrome', '打开或切换到本会话独立的外部 Chrome 窗口'],
  ['/browser', '打开侧边浏览器'],
  ['/review', '查看变更和审批'],
  ['/stop', '停止当前任务，保留目标进度'],
  ['/pause', '暂停目标'],
  ['/resume', '继续目标'],
  ['/cancel', '取消目标'],
  ['/archive', '归档当前会话'],
  ['/restore', '管理已归档会话'],
  ['/delete', '删除当前会话…'],
  ['/help', '查看全部命令'],
] as const;
const demoCommands = [
  ['/image', '预览一张项目图片，例如 /image logo.png'],
  ['/agents', '并行执行只读子任务'],
  ['/ask', '体验单选、多选和文字回答'],
  ['/files', '列出项目文件'],
  ['/read', '读取文件，例如 /read README.md'],
  ['/search', '搜索文本，例如 /search TODO'],
  ['/skill', '读取指定技能'],
  ['/fix', '运行计算器示例修复'],
] as const;

export type LocalCommand = typeof local[number][0];
export function commands(demo: boolean) {
  if (!demo) return local;
  return [...local.map(row => row[0] === '/goal' ? ['/goal', '运行一轮离线目标，例如 /goal /files'] as const :
    row[0] === '/canvas' ? ['/canvas', '生成一张示例图表卡片'] as const : row), ...demoCommands];
}

/** Keep file paths, Demo commands and provider-specific commands intact. */
export function parseCommand(text: string, demo = false) {
  const match = /^(\/\w+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const entry = local.find(([name]) => name === match?.[1]);
  if (!entry || demo && entry[0] === '/canvas') return;
  const args = match?.[2]?.trim() ?? '';
  if (entry[0] === '/goal' && ['pause', 'resume', 'cancel'].includes(args)) {
    return { name: ('/' + args) as LocalCommand, args: '' };
  }
  return { name: entry[0], args };
}

export function suggestions(text: string, demo: boolean) {
  const choices = /^\/[a-z]*$/.test(text) ? commands(demo).filter(([name]) => name.startsWith(text)) : [];
  // In Demo, /skill (read) is an exact match even though /skills also matches the prefix.
  return choices.sort(([a], [b]) => Number(b === text) - Number(a === text));
}

export function completion(name: string) {
  return ['/goal', '/image', '/read', '/search', '/skill'].includes(name) ? name + ' ' : name;
}

/** Use the same left boundary as prepareSkillMessage. Never complete escaped or embedded dollars. */
export function skillQuery(text: string, caret: number, demo: boolean) {
  const before = text.slice(0, caret);
  const mention = /(?<![\w$\\])\$([\w.:-]*)$/.exec(before);
  const read = demo ? /^(?:\/goal\s+)?\/skill\s+([\w.:-]*)$/.exec(before) : null;
  if (!mention && !read) return;
  const query = (mention || read)![1];
  const start = caret - query.length - (mention ? 1 : 0);
  const suffix = /^[\w.:-]*/.exec(text.slice(caret))![0].replace(/\.+$/, '');
  return { start, end: caret + suffix.length, query, read: !!read };
}

export function skillSuggestions(skills: ExtensionInventory['skills'], query: string) {
  const search = query.toLowerCase();
  const rank = (name: string) => name === query ? 0 : name.toLowerCase().startsWith(search) ? 1 : 2;
  return skills.filter(skill => skill.name.toLowerCase().includes(search))
    .sort((a, b) => rank(a.name) - rank(b.name)).slice(0, 32)
    .map(skill => ['$' + skill.name, skill.description] as const);
}

export function insertSkill(text: string, name: string, start: number, end: number, demo: boolean) {
  const pending = start === end && skillQuery(text, start, demo);
  const left = text.slice(0, pending ? pending.start : start);
  const right = text.slice(pending ? pending.end : end);
  const gap = left && !/\s$/.test(left) ? ' ' : '';
  // Demo has no natural language model. Offer its real read_skill command in an empty draft.
  const prefix = pending && pending.read ? '' : demo && !right.trim() && /^(?:\/goal\s+)?$/.test(left) ? '/skill ' : '$';
  const inserted = left + gap + prefix + name + (prefix === '$' && !/^\s/.test(right) ? ' ' : '');
  return { text: inserted + right, caret: inserted.length };
}

const local = [
  ['/goal', '启动目标模式，每次启动或继续最多 5 轮'],
  ['/new', '新建会话'],
  ['/model', '选择平台和模型'],
  ['/settings', '打开项目设置'],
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
  ['/agents', '并行执行只读子任务'],
  ['/files', '列出项目文件'],
  ['/read', '读取文件，例如 /read README.md'],
  ['/search', '搜索文本，例如 /search TODO'],
  ['/skill', '读取指定技能'],
  ['/fix', '运行计算器示例修复'],
] as const;

export type LocalCommand = typeof local[number][0];
export function commands(demo: boolean) {
  if (!demo) return local;
  return [...local.map(row => row[0] === '/goal' ? ['/goal', '运行一轮离线目标，例如 /goal /files'] as const : row), ...demoCommands];
}

/** Keep file paths, Demo commands and provider-specific commands intact. */
export function parseCommand(text: string) {
  const match = /^(\/\w+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const entry = local.find(([name]) => name === match?.[1]);
  if (!entry) return;
  const args = match?.[2]?.trim() ?? '';
  if (entry[0] === '/goal' && ['pause', 'resume', 'cancel'].includes(args)) {
    return { name: ('/' + args) as LocalCommand, args: '' };
  }
  return { name: entry[0], args };
}

export function suggestions(text: string, demo: boolean) {
  return /^\/[a-z]*$/.test(text) ? commands(demo).filter(([name]) => name.startsWith(text)) : [];
}

export function completion(name: string) {
  return ['/goal', '/read', '/search', '/skill'].includes(name) ? name + ' ' : name;
}

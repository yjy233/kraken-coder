import { stripVTControlCharacters } from 'node:util';
import type { Approve } from '../tools/registry.js';
import type { AskUser, QuestionAnswer } from '../tools/questions.js';

type ReadLine = (prompt: string, signal: AbortSignal) => Promise<string>;

// Keep model-supplied text on a single line, outside Kraken's own input prompt.
const display = (value: string) => stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

export function terminalPrompts(read?: ReadLine): { approve: Approve; askUser: AskUser } {
  if (!read) return { approve: async () => false, askUser: async () => null };

  // Child approvals can arrive while the root is asking a question. readline
  // can only handle one reader, and an answer must never grant permission.
  let pending = Promise.resolve();
  function serial<T>(signal: AbortSignal, prompt: () => Promise<T>): Promise<T> {
    const result = pending.then(() => { signal.throwIfAborted(); return prompt(); });
    pending = result.then(() => {}, () => {});
    return result;
  }

  const approve: Approve = (request, signal) => serial(signal, async () => {
    const prompt = request.commandPrefix
      ? `y 批准一次，p 以后也允许此工作区的「${request.commandPrefix}」${request.commandPrefix.startsWith('npm ') ? '项目脚本' : '及其常用显示参数'}，Enter 拒绝 [y/p/N] `
      : '批准本次操作？[y/N] ';
    const answer = (await read(`\n${request.name} 申请执行：\n${request.preview}\n${prompt}`, signal)).trim().toLowerCase();
    if (request.commandPrefix && answer === 'p') return 'remember';
    return answer === 'y';
  });

  const askUser: AskUser = (questions, signal) => serial(signal, async () => {
    const answers: QuestionAnswer[] = [];
    for (const [i, q] of questions.entries()) {
      let prompt = i === 0 ? '\n回答会保存在会话中并发送给模型。请勿输入密钥。输入 /skip 跳过本组问题。\n' : '';
      prompt += `[${i + 1}/${questions.length}] ${q.header ? display(q.header) + ' · ' : ''}${display(q.question)}\n`;
      const selected: string[] = [];
      const options = q.options;
      let custom = !options;
      if (options) {
        for (const [index, option] of options.entries()) {
          prompt += `  ${index + 1}) ${display(option.label)}${option.description ? ' — ' + display(option.description) : ''}\n`;
        }
        prompt += '  0) 其他（自行填写）\n';
        const hint = q.multiSelect ? '选择编号（多选用逗号分隔）> ' : '选择一个编号> ';
        for (;;) {
          const line = (await read(prompt + hint, signal)).trim();
          if (line === '/skip') return null;
          const ids = line.split(/[,，\s]+/);
          if ((q.multiSelect || ids.length === 1) && ids.every(id => /^\d$/.test(id) && Number(id) <= options.length)
            && new Set(ids).size === ids.length) {
            for (const id of ids) {
              if (id === '0') custom = true;
              else selected.push(options[Number(id) - 1]!.label);
            }
            break;
          }
          prompt = '编号无效或重复，请重新输入。';
        }
        prompt = '';
      }
      if (!custom) { answers.push({ selected }); continue; }
      for (;;) {
        const text = (await read(prompt + '输入回答> ', signal)).trim();
        if (text === '/skip') return null;
        if (text && text.length <= 1000) { answers.push({ selected, text }); break; }
        prompt = '回答需包含 1–1000 个字符。';
      }
    }
    return answers;
  });
  return { approve, askUser };
}

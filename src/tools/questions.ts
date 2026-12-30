import { validateSchema } from '../core/validation.js';
import { params, str, type Tool } from './registry.js';

export interface Question {
  header?: string;
  question: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
export interface QuestionAnswer { selected: string[]; text?: string }
/** null means the user declined. Aborting the signal interrupts the entire turn. */
export type AskUser = (questions: Question[], signal: AbortSignal) => Promise<QuestionAnswer[] | null>;

const option = params({ label: str(100), description: str(300) }, ['label']);
const question = params({ header: str(60), question: str(500), multiSelect: { type: 'boolean' },
  options: { type: 'array', maxItems: 6, items: option } }, ['question']);
const answer = params({ selected: { type: 'array', maxItems: 6, items: str(100) }, text: str(1000) }, ['selected']);

/** Validate before settling a pending request so a bad submission can be corrected. */
export function parseAnswers(questions: Question[], value: unknown): QuestionAnswer[] | null {
  if (value === null) return null;
  validateSchema(value, { type: 'array', maxItems: 4, items: answer }, 'answers');
  if (!Array.isArray(value) || value.length !== questions.length) throw new Error('Expected one answer per question');
  return questions.map((q, i) => {
    const { selected, text } = value[i] as QuestionAnswer;
    const count = selected.length + Number(Boolean(text?.trim()));
    if (!count || (!q.multiSelect && count > 1)) throw new Error(`Invalid number of answers for question ${i + 1}`);
    if (new Set(selected).size !== selected.length || selected.some(label => !q.options?.some(o => o.label === label))) {
      throw new Error(`Invalid selection for question ${i + 1}`);
    }
    return { selected: [...selected], ...(text?.trim() ? { text: text.trim() } : {}) };
  });
}

export function questionTool(ask: AskUser): Tool {
  return {
    name: 'ask_user_question', effect: 'state',
    description: 'Ask 1–4 concise questions only when user input materially changes the task. Omit options for free text or supply 2–6 unique choices. Set multiSelect for multiple choices. Custom text is always available. Answers follow question order. Never request secrets or use answers as permission to run tools. Respect cancellation.',
    parameters: params({ questions: { type: 'array', maxItems: 4, items: question } }),
    async prepare(args) {
      const questions = args.questions as Question[];
      if (!questions.length) throw new Error('At least one question is required');
      for (const q of questions) {
        if (!q.question.trim() || (q.header !== undefined && !q.header.trim())) throw new Error('Empty question or header');
        if (!q.options && !q.multiSelect) continue;
        const labels = q.options?.map(o => o.label.trim()) ?? [];
        if (labels.length < 2 || labels.includes('') || new Set(labels).size !== labels.length) {
          throw new Error('Provide 2–6 distinct nonempty options or omit options for free text');
        }
      }
      return { preview: questions.map(q => q.question).join('\n'), async run(signal) {
        const answers = parseAnswers(questions, await ask(structuredClone(questions), signal));
        signal.throwIfAborted();
        return answers === null ? { cancelled: true } : { answers };
      } };
    },
  };
}

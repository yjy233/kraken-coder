import { useState } from 'react';
import { ChevronDown, ChevronRight, MessageCircleQuestion } from 'lucide-react';
import type { PendingQuestion, QuestionAnswer } from '../../src/server/protocol.js';
import type { Workspace } from './useWorkspace.js';

export function QuestionCard({ workspace: w, request }: { workspace: Workspace; request: PendingQuestion }) {
  const { questions, id } = request;
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => ({ selected: [] })));
  const [step, setStep] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const key = 'answer-' + id;
  const busy = w.opening || w.offline || w.busy.some(action => action === key || action === 'stop' || action === 'goal');
  const question = questions[step], answer = answers[step];
  const last = step === questions.length - 1;
  const ready = answer.selected.length > 0 || !!answer.text?.trim();
  function update(value: QuestionAnswer) {
    setAnswers(previous => previous.map((entry, index) => index === step ? value : entry));
  }
  function select(label: string, checked: boolean) {
    if (!question.multiSelect) return update({ selected: [label] });
    const selected = checked ? [...answer.selected, label] : answer.selected.filter(value => value !== label);
    update({ ...answer, selected });
  }
  function submit(value: QuestionAnswer[] | null) {
    void w.act(key, target => window.kraken.answerQuestion(target, id, value));
  }
  return <section className="question-card" aria-label="回答问题">
    <button className="question-heading" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
      <MessageCircleQuestion />
      <strong>{collapsed ? '等待回答' : '请回答'}</strong>
      {questions.length > 1 && <span>{step + 1} / {questions.length}</span>}
      <span className="ellipsis">{question.header}</span>
      {collapsed ? <ChevronRight /> : <ChevronDown />}
    </button>
    {!collapsed && <>
      <fieldset key={step} disabled={busy}>
        <legend aria-live="polite">{question.question}</legend>
        {question.options && <div className="question-options">
          {question.options.map(({ label, description }) => <label key={label}>
            <input type={question.multiSelect ? 'checkbox' : 'radio'} name={'question-' + id + '-' + step}
              checked={answer.selected.includes(label)} onChange={event => select(label, event.target.checked)} />
            <span>{label}{description && <small>{description}</small>}</span>
          </label>)}
        </div>}
        <textarea rows={question.options ? 1 : 2} maxLength={1000} value={answer.text ?? ''}
          aria-label={question.options ? '其他答案' : '文字回答'}
          placeholder={!question.options ? '输入你的回答…' : question.multiSelect ? '可多选，也可补充其他答案…' : '或输入其他答案…'}
          onChange={event => update({ selected: question.multiSelect ? answer.selected : [], text: event.target.value })} />
      </fieldset>
      <div className="question-actions row">
        <button disabled={busy} title="跳过本组问题并继续任务" onClick={() => submit(null)}>跳过提问</button>
        <small>回答会保存在会话中，请勿填写密钥。</small>
        <span className="spacer" />
        {step > 0 && <button className="secondary" disabled={busy} onClick={() => setStep(step - 1)}>上一步</button>}
        <button className="primary" disabled={busy || !ready}
          onClick={() => last ? submit(answers) : setStep(step + 1)}>{last ? '提交回答' : '下一步'}</button>
      </div>
    </>}
  </section>;
}

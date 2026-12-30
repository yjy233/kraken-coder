import { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft } from 'lucide-react';
import type { ExtensionInventory, SessionSummary } from '../shared.js';
import { completion, insertSkill, parseCommand, skillQuery, skillSuggestions, suggestions } from './commands.js';
import { errorText, type Workspace } from './useWorkspace.js';

export type CommandActions = {
  settings(): void;
  context(): void;
  schedules(): void;
  review(): void;
  browser(): void;
  chrome(): void;
  archives(): void;
  extensions(tab: 'skills' | 'plugins'): void;
  remove(session: SessionSummary): void;
  help(): void;
};

export function useCommandInput(w: Workspace, actions: CommandActions) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const demo = w.view!.project.settings.provider === 'demo';
  const disabled = w.offline || w.opening;
  const turn = w.current!.turn, running = turn?.status === 'running';
  const [caret, setCaret] = useState(0);
  const [skills, setSkills] = useState<ExtensionInventory['skills']>([]);
  const workspaceId = w.target!.workspaceId;
  const mention = open && !disabled ? skillQuery(w.draft, caret, demo) : undefined;
  const lookingUp = !!mention;
  const choices = useMemo(() => {
    if (mention) return skillSuggestions(skills, mention.query);
    return open && !disabled ? suggestions(w.draft, demo) : [];
  }, [skills, mention?.query, open, disabled, w.draft, demo]);
  // Scan once per mention, never on each keystroke. Closing the menu drops stale results.
  useEffect(() => {
    if (!lookingUp) { setSkills([]); return; }
    let current = true;
    void window.kraken.extensions(workspaceId).then(({ skills }) => { if (current) setSkills(skills); })
      .catch(reason => { if (current) w.setNotice(errorText(reason)); });
    return () => { current = false; };
  }, [lookingUp, workspaceId]);
  const selected = choices[highlight] ?? choices[0];
  const other = w.activity[w.target!.workspaceId]?.find(item => item.running && item.sessionId !== w.target!.sessionId);
  const local = parseCommand(w.draft);
  const available = !disabled && !w.busy.some(name => ['send', 'goal', 'stop'].includes(name));
  const canSend = available && !!w.draft.trim() && (!other || !!local);
  useEffect(() => { if (!disabled) input.current?.focus(); }, [w.key, disabled]);
  useEffect(() => {
    if (selected) document.getElementById('command-' + selected[0].slice(1))?.scrollIntoView({ block: 'nearest' });
  }, [selected?.[0]]);
  function fill(text: string) {
    w.edit(text); input.current?.focus();
    setOpen(text === '/' || text === '/skill '); setHighlight(0); setCaret(text.length);
  }
  function chooseSkill(name: string) {
    const el = input.current;
    if (!el) return;
    const next = insertSkill(w.draft, name, el.selectionStart, el.selectionEnd, demo);
    if (next.text.length > el.maxLength) { w.setNotice('输入内容已达长度上限，请缩短后再添加技能。'); return; }
    w.edit(next.text);
    setOpen(false);
    requestAnimationFrame(() => {
      if (!el.isConnected) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }
  function stop(clearDraft = false) {
    if (w.goal?.status === 'active') void w.act('goal', target => window.kraken.goalAction(target, 'pause'), clearDraft);
    else if (running) void w.act('stop', target => window.kraken.cancelTurn(target, turn.id), clearDraft);
    else { w.setNotice('当前没有正在运行的任务。'); if (clearDraft) fill(''); }
  }
  function submit(followUp = false, command = local) {
    if (!available || (!command && !canSend)) return;
    setOpen(false);
    if (!command) { w.send(followUp); return; }
    const { name, args } = command;
    if (args && name !== '/goal') { w.setNotice(name + ' 不接受参数。'); return; }
    if (name === '/goal' && !args) { fill('/goal '); return; }
    if (name === '/stop') { stop(true); return; }
    if (name === '/goal' || name === '/pause' || name === '/resume' || name === '/cancel') {
      const action = name === '/goal' ? 'start' : name === '/pause' ? 'pause' : name === '/resume' ? 'resume' : 'cancel';
      void w.act('goal', target => window.kraken.goalAction(target, action, args || undefined), true);
      return;
    }
    const session = w.view!.sessions.find(item => item.id === w.target!.sessionId) ?? w.current!.session;
    fill('');
    switch (name) {
      case '/new': void w.create(); break;
      case '/model': case '/settings': actions.settings(); break;
      case '/context': actions.context(); break;
      case '/schedule': actions.schedules(); break;
      case '/chrome': actions.chrome(); break;
      case '/browser': actions.browser(); break;
      case '/skills': actions.extensions('skills'); break;
      case '/plugins': actions.extensions('plugins'); break;
      case '/review': actions.review(); break;
      case '/archive': void w.manageSession('archiveSession', session); break;
      case '/restore': actions.archives(); break;
      case '/delete': actions.remove(session); break;
      case '/help': actions.help(); break;
    }
  }
  function choose(name: string) {
    if (name.startsWith('$')) { chooseSkill(name.slice(1)); return; }
    const command = parseCommand(name);
    if (command && name !== '/goal') submit(false, command);
    else fill(completion(name));
  }
  const field = <>
    {selected && <div className="command-menu" role="listbox" aria-label={mention ? '可用技能' : '斜杠命令'} id="command-list">
      {choices.map(([name, description]) => <button key={name} role="option" tabIndex={-1} id={'command-' + name.slice(1)}
        title={name + ' · ' + description} data-skill={mention ? name.slice(1) : undefined}
        aria-selected={name === selected[0]} onMouseDown={event => event.preventDefault()} onClick={() => choose(name)}>
        <code className="ellipsis">{name}</code><span className="ellipsis">{description}</span>{name === selected[0] && <CornerDownLeft />}
      </button>)}
    </div>}
    <textarea ref={input} rows={2} maxLength={32000} aria-label="任务输入框" value={w.draft}
      aria-autocomplete="list" aria-controls={selected ? 'command-list' : undefined}
      aria-activedescendant={selected ? 'command-' + selected[0].slice(1) : undefined}
      onChange={event => { w.edit(event.target.value); setCaret(event.target.selectionStart); setOpen(true); setHighlight(0); }}
      onSelect={event => setCaret(event.currentTarget.selectionStart === event.currentTarget.selectionEnd ? event.currentTarget.selectionStart : 0)}
      onBlur={() => setOpen(false)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey) return;
        if (selected && !event.metaKey && !event.ctrlKey) {
          if (event.key === 'Escape') { event.preventDefault(); setOpen(false); return; }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setHighlight((highlight + (event.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length);
            return;
          }
          if (mention?.read && event.key === 'Enter' && selected[0] === '$' + mention.query) {
            event.preventDefault(); submit(); return;
          }
          if (mention && (event.key === 'Tab' || event.key === 'Enter')) {
            event.preventDefault(); choose(selected[0]); return;
          }
          if (event.key === 'Tab') { event.preventDefault(); fill(completion(selected[0])); return; }
          if (event.key === 'Enter' && completion(selected[0]) !== w.draft) { event.preventDefault(); choose(selected[0]); return; }
        }
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (canSend) submit(running && (event.metaKey || event.ctrlKey));
      }}
      placeholder={running ? '调整当前任务，或排到下一轮…' : demo ? '输入离线指令，如 /files 或 /read README.md' : '描述任务，输入 / 查看命令…'} />
  </>;
  return { field, chooseSkill, canSend, fill, other, submit, stop, local };
}

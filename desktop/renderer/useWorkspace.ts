import { useEffect, useRef, useState } from 'react';
import type { ActivityMap, DesktopBridge, GoalState, Project, ProjectView, SessionSummary, Target } from '../shared.js';
import { receive, type Conversation } from './session.js';

export const errorText = (value: unknown) => value instanceof Error ? value.message : String(value);
const api = window.kraken;

export function useWorkspace() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activity, setActivity] = useState<ActivityMap>({});
  const [view, setView] = useState<ProjectView>();
  const [target, setTarget] = useState<Target>();
  const [current, setCurrent] = useState<Conversation | null>(null);
  const [goal, setGoal] = useState<GoalState | null>(null);
  const goalVersion = useRef(0);
  const [notice, setNotice] = useState('');
  const [opening, setOpening] = useState(true);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const subscription = useRef<ReturnType<DesktopBridge['watchSession']> | null>(null);
  const sequence = useRef(0);
  const active = useRef<Target | undefined>(undefined);
  const openingId = useRef(0);
  const listVersion = useRef(0);
  const pending = useRef(new Set<string>());

  function release() {
    ++sequence.current;
    ++listVersion.current;
    active.current = undefined;
    subscription.current?.dispose();
    subscription.current = null;
    pending.current = new Set();
    setGoal(null); setTarget(undefined); setCurrent(null); setBusy([]); setOffline(false); setNotice('');
  }

  async function refresh(workspaceId: string) {
    const version = ++listVersion.current;
    try {
      const sessions = await api.sessions(workspaceId);
      if (version !== listVersion.current) return;
      setView(old => old?.project.workspaceId === workspaceId ? { ...old, sessions } : old);
    } catch (error) {
      if (version === listVersion.current) setNotice(errorText(error));
    }
  }

  async function select(next: Target) {
    release();
    const version = sequence.current;
    active.current = next; setTarget(next);
    try {
      let awaitingPrompt = true;
      const watch = api.watchSession(next, frame => {
        if (version !== sequence.current) return;
        setCurrent(old => receive(old, next.sessionId, frame));
        // Projects without submit hooks checkpoint the prompt directly as a user message.
        // Show its title in the sidebar while the turn is still running.
        if (frame.type === 'snapshot') awaitingPrompt = frame.snapshot.session.title === '新会话';
        if (awaitingPrompt && frame.type === 'event' && (frame.event.type === 'turn.input' ||
            (frame.event.type === 'message' && (frame.event.message as { role?: string })?.role === 'user'))) {
          awaitingPrompt = false;
          void refresh(next.workspaceId);
        }
        if (frame.type === 'state' && frame.turn?.status !== 'running') void refresh(next.workspaceId);
      });
      subscription.current = watch;
      await watch.ready;
      if (version !== sequence.current) return;
      // A goal event can arrive while the initial snapshot is in flight.
      const revision = goalVersion.current;
      try {
        const data = await api.getGoal(next);
        if (version === sequence.current && revision === goalVersion.current) setGoal(data);
      } catch (error) {
        if (version === sequence.current && revision === goalVersion.current) setNotice(errorText(error));
      }
    } catch (error) {
      if (version !== sequence.current) return;
      subscription.current?.dispose(); subscription.current = null;
      setOffline(true); setNotice(errorText(error));
    }
  }

  async function activate(next: ProjectView, request: number, requestedSession?: string, create = false) {
    if (request !== openingId.current) return;
    const { project, sessions } = next;
    const { workspaceId } = project;
    release();
    setView(next);
    setProjects(old => [project, ...old.filter(item => item.workspaceId !== workspaceId)]);
    if (next.keyUnavailable) return;
    const wanted = requestedSession ?? project.lastSession;
    let session = sessions.find(item => item.id === wanted) ?? sessions[0];
    if (create || !session) {
      session = await api.createSession(workspaceId);
      if (request !== openingId.current) return;
      setView({ ...next, sessions: [session, ...sessions] });
    }
    await select({ workspaceId, sessionId: session.id });
  }

  async function open(load: () => Promise<ProjectView | null>, session?: string, create = false) {
    const request = ++openingId.current;
    setOpening(true); setNotice('');
    try {
      const next = await load();
      if (next) await activate(next, request, session, create);
    } catch (error) {
      if (request === openingId.current) setNotice(errorText(error));
    } finally {
      if (request === openingId.current) setOpening(false);
    }
  }

  const choose = () => open(() => api.chooseProject());
  const recent = (id: string, session?: string) => open(() => api.openRecent(id), session);
  const create = () => view && !offline ? open(async () => view, undefined, true) : choose();

  async function forget(id: string) {
    try {
      await api.forgetProject(id);
      if (active.current?.workspaceId === id || view?.project.workspaceId === id) {
        ++openingId.current;
        release(); setView(undefined); setOpening(false);
      }
      setProjects(old => old.filter(item => item.workspaceId !== id));
    } catch (error) { setNotice(errorText(error)); }
  }

  useEffect(() => {
    const stop = api.onHostEvent(event => {
      if (event.type === 'activity') setActivity(event.activity);
      if (event.type === 'schedules' && event.workspaceId === active.current?.workspaceId) void refresh(event.workspaceId);
      if (event.type === 'goal' && event.target.workspaceId === active.current?.workspaceId
          && event.target.sessionId === active.current.sessionId) {
        ++goalVersion.current;
        setGoal(event.goal);
      }
      if (event.type === 'focus') void recent(event.target.workspaceId, event.target.sessionId);
      if (event.type === 'disconnected' && event.workspaceId === active.current?.workspaceId) {
        ++sequence.current;
        subscription.current?.dispose(); subscription.current = null;
        setOffline(true); setNotice(event.message);
      }
    });
    const request = ++openingId.current;
    void api.bootstrap().then(({ projects, activity }) => {
      if (request !== openingId.current) return;
      setProjects(projects); setActivity(activity);
      if (projects[0]) return recent(projects[0].workspaceId);
      setOpening(false);
    }).catch(error => { setOpening(false); setNotice(errorText(error)); });
    return () => { ++openingId.current; ++sequence.current; stop(); subscription.current?.dispose(); };
  }, []);

  const key = target ? target.workspaceId + '/' + target.sessionId : '';
  const draft = drafts[key] ?? '';
  function edit(text: string) {
    setDrafts(old => ({ ...old, [key]: text }));
  }
  async function act(name: string, command: (target: Target) => Promise<unknown>, clearDraft = false) {
    if (!target || !current || active.current !== target || opening || offline || pending.current.has(name)) return;
    const version = sequence.current;
    pending.current.add(name);
    setBusy(Array.from(pending.current)); setNotice('');
    try {
      await command(target);
      // The stream might already have delivered a later turn. Never install POST results as state.
      if (name === 'send' || clearDraft) setDrafts(old => old[key] === draft ? { ...old, [key]: '' } : old);
    } catch (error) {
      if (version !== sequence.current) return;
      const message = errorText(error);
      if (name.startsWith('approve-') || name.startsWith('answer-')) await select(target);
      if (active.current === target) setNotice(name === 'send' ? message + ' 请先核对会话记录，再决定是否重发。' : message);
    } finally {
      if (version === sequence.current) {
        pending.current.delete(name);
        setBusy(Array.from(pending.current));
      }
    }
  }
  function retryKey() {
    if (!view?.temporaryKey) return;
    const { project } = view;
    return act('retryKey', async () => {
      await api.retryKey(project.workspaceId, project.settings.baseUrl);
      setView(old => old?.project === project ? { ...old, temporaryKey: false } : old);
    });
  }
  function send(followUp = false) {
    const text = draft.trim(), turn = current?.turn;
    if (!text) return;
    void act('send', target => turn?.status === 'running'
      ? api.queueInput(target, turn.id, followUp ? 'follow_up' : 'steer', text)
      : api.startTurn(target, text));
  }
  function manageSession(action: 'archiveSession' | 'restoreSession' | 'deleteSession', session: SessionSummary) {
    if (!target || opening || offline) return;
    const { workspaceId } = target;
    const change = async () => {
      await api[action]({ workspaceId, sessionId: session.id });
      if (action !== 'restoreSession') setDrafts(old => {
        const next = { ...old };
        delete next[workspaceId + '/' + session.id];
        return next;
      });
    };
    // Keep the current transcript and its scroll position when removing a different session.
    if (action !== 'restoreSession' && target.sessionId !== session.id) {
      return act('manage', async () => { await change(); await refresh(workspaceId); });
    }
    return open(async () => {
      await change();
      if (active.current === target) release();
      return api.openRecent(workspaceId);
    }, action === 'restoreSession' ? session.id : undefined);
  }
  const switchSession = (session: SessionSummary) => {
    if (view && !opening) void select({ workspaceId: view.project.workspaceId, sessionId: session.id });
  };
  return { projects, activity, view, target, current, goal, manageSession, offline, notice, opening, busy, draft, key,
    choose, recent, create, forget, switchSession, edit, act, send, setNotice, retryKey,
    saved: (next: ProjectView) => open(async () => next, target?.sessionId) };
}
export type Workspace = ReturnType<typeof useWorkspace>;

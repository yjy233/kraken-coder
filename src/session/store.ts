import { appendFileSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Event, Message } from '../core/types.js';
import { profileForBaseUrl } from '../providers/profiles.js';
export interface Meta { id: string; workspace: string; provider: string }
export interface RecordLine { version: 1; seq: number; time: string; event: Event }
function isSelectableChatProvider(name: string): boolean {
  // Legacy journals store "compatible:<model>:<endpoint>", including colons in some model IDs.
  const match = /^compatible:\S+?:(https?:\/\/\S+)\/chat\/completions$/.exec(name);
  return !!match && !!profileForBaseUrl(match[1]!);
}
export function sessionProvidersMatch(stored: unknown, current: string): boolean {
  return typeof stored === 'string' && (stored === current || (isSelectableChatProvider(stored) && isSelectableChatProvider(current)));
}
export function sessionId(id: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Session ID must contain 1–80 letters, numbers, _ or -');
  return id;
}
/** Reject redirected storage directories before operating on their children. */
export function checkStorageDirectory(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error('Invalid session storage directory');
}
function journalExists(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('Invalid session journal');
  return true;
}
function lockJournal(path: string): string {
  const lock = path + '.lock';
  try { mkdirSync(lock, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Session is locked: ${lock}. Check the recorded PID before removing a stale lock.`);
    throw error;
  }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    return lock;
  } catch (error) { rmSync(lock, { recursive: true, force: true }); throw error; }
}
function assertOwner(records: RecordLine[], meta: Meta): void {
  const first = records[0]?.event;
  if (first?.type !== 'session.created' || first.workspace !== meta.workspace || !sessionProvidersMatch(first.provider, meta.provider) || first.id !== meta.id) {
    throw new Error('Session belongs to a different workspace/provider/model; use a new session');
  }
}
function readJournal(path: string): { records: RecordLine[]; validBytes: number } {
  if (!journalExists(path)) return { records: [], validBytes: 0 };
  if (statSync(path).size > 32_000_000) throw new Error('Session exceeds teaching journal limit (32 MB)');
  const raw = readFileSync(path, 'utf8');
  const last = raw.lastIndexOf('\n');
  const complete = raw.slice(0, last + 1);
  const records = complete ? complete.trimEnd().split('\n').map((line, i): RecordLine => {
    let r: RecordLine;
    try { r = JSON.parse(line) as RecordLine; } catch { throw new Error(`Corrupt journal line ${i + 1}`); }
    if (r.version !== 1 || r.seq !== i || !r.event || typeof r.event.type !== 'string') throw new Error(`Invalid journal record ${i + 1}`);
    return r;
  }) : [];
  return { records, validBytes: Buffer.byteLength(complete) };
}
/** 同一 session 一个写者；每个事件同步追加并 fsync，先落盘工具意图再执行。 */
export class SessionStore {
  readonly records: RecordLine[];
  private fd: number;
  private closed = false;
  private constructor(readonly path: string, private lock: string, records: RecordLine[]) {
    this.records = records; this.fd = openSync(path, 'a', 0o600);
  }
  static open(home: string, meta: Meta): SessionStore {
    sessionId(meta.id);
    const folder = resolve(home, 'sessions'); mkdirSync(folder, { recursive: true, mode: 0o700 });
    checkStorageDirectory(folder);
    const path = join(folder, meta.id + '.jsonl'), lock = lockJournal(path);
    let store: SessionStore | undefined;
    try {
      if (journalExists(path + '.archived')) throw new Error('Session is archived');
      const { records, validBytes } = readJournal(path);
      if (records.length) assertOwner(records, meta);
      // 仅修剪没有换行的尾部；完整行损坏必须报错，不能静默跳过。
      if (existsSync(path) && statSync(path).size !== validBytes) truncateSync(path, validBytes);
      store = new SessionStore(path, lock, records);
      if (!records.length) store.append({ type: 'session.created', ...meta });
      return store;
    } catch (error) {
      if (store) store.close();
      else rmSync(lock, { recursive: true, force: true });
      throw error;
    }
  }
  append(event: Event): void {
    if (this.closed) throw new Error('Session is closed');
    const record: RecordLine = { version: 1, seq: this.records.length, time: new Date().toISOString(), event };
    appendFileSync(this.fd, JSON.stringify(record) + '\n'); fsyncSync(this.fd); this.records.push(record);
  }
  messages(forProvider?: string): Message[] {
    // Old turns inherit session.created.provider until the first recorded per-turn selection.
    let source = this.records[0]?.event.provider;
    const messages: Message[] = [];
    for (const { event } of this.records) {
      if (event.type === 'turn.started' && typeof event.provider === 'string') source = event.provider;
      if (event.type !== 'message') continue;
      const message = event.message as Message;
      if (forProvider && source !== forProvider && message.role === 'assistant') {
        const { reasoningContent, responseItems, openRouterReasoning, ...portable } = message;
        messages.push(portable);
      } else messages.push(message);
    }
    return messages;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; try { closeSync(this.fd); } finally { rmSync(this.lock, { recursive: true, force: true }); }
  }
}
export function readSession(home: string, id: string, archived = false): RecordLine[] {
  const folder = resolve(home, 'sessions');
  checkStorageDirectory(folder);
  const path = join(folder, sessionId(id) + (archived ? '.jsonl.archived' : '.jsonl'));
  if (!journalExists(path)) throw new Error(`Unknown session: ${id}`);
  return readJournal(path).records;
}
export function listSessions(home: string, archived = false): unknown[] {
  const folder = resolve(home, 'sessions');
  checkStorageDirectory(folder);
  if (!existsSync(folder)) return [];
  const suffix = archived ? '.jsonl.archived' : '.jsonl';
  return readdirSync(folder).filter(f => f.endsWith(suffix)).sort().flatMap(file => {
    const records = readJournal(join(folder, file)).records;
    if (records[0]?.event.id !== file.slice(0, -suffix.length)) return [];
    return [{ ...records[0].event, events: records.length, updated: records.at(-1)?.time }];
  });
}

/** Both names share the writer lock. Never create a missing session or replace an existing journal. */
export function changeSession(home: string, meta: Meta, operation: 'archive' | 'restore' | 'delete', removeJobs: () => void): void {
  const folder = resolve(home, 'sessions');
  checkStorageDirectory(folder);
  const path = join(folder, sessionId(meta.id) + '.jsonl'), archived = path + '.archived';
  const lock = lockJournal(path);
  try {
    const active = journalExists(path), hidden = journalExists(archived);
    if (active && hidden) throw new Error('Conflicting session journals');
    if ((!active && !hidden) || (operation === 'archive' && hidden) || (operation === 'restore' && active)) {
      throw new Error('会话不存在或状态已变更，请刷新列表');
    }
    const source = hidden ? archived : path;
    assertOwner(readJournal(source).records, meta);
    if (operation === 'delete') {
      const agents = resolve(home, 'agents'), goals = resolve(home, 'goals');
      checkStorageDirectory(agents);
      checkStorageDirectory(goals);
      checkStorageDirectory(join(agents, meta.id));
      removeJobs();
      rmSync(join(goals, meta.id + '.json'), { force: true });
      rmSync(join(agents, meta.id), { recursive: true, force: true });
      rmSync(source);
    } else renameSync(source, hidden ? path : archived);
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

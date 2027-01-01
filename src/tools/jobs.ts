import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { checkStorageDirectory, sessionId } from '../session/store.js';
import { executeShell } from './shell.js';

export type JobStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'unknown';
export type OnExit = 'resume' | 'record';
export interface JobInfo {
  job_id: string; origin_turn_id: string; command: string; status: JobStatus; on_exit: OnExit;
  started_at: string; finished_at?: string; wake_pending?: boolean; exit_code: number | null; signal: string | null; timed_out: boolean;
}
export interface JobResult extends JobInfo { output: string; cursor: number; truncated: boolean }

export interface ShellJobTools {
  start(command: string, yieldMs: number, timeoutMs: number, onExit: OnExit, signal: AbortSignal): Promise<JobResult>;
  wait(id: string, cursor: number, waitMs: number, signal: AbortSignal): Promise<JobResult>;
  cancel(id: string): boolean;
  discardUnpublished(): void;
}
interface OwnedJob {
  session: string; result: JobResult; controller: AbortController; done: Promise<void>;
  yielded: boolean; published: boolean; acknowledged: boolean;
}
const OUTPUT_LIMIT = 16_000, PAGE_LIMIT = 12_000, MAX_ACTIVE = 16, MAX_OWNED = 128;
export const JOB_TIMEOUT_LIMIT = 10_800_000, JOB_WAIT_LIMIT = 300_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function duration(value: number, max: number, min = 0): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid job duration or cursor');
}
function info({ output: _output, truncated: _truncated, cursor: _cursor, ...fields }: JobResult): JobInfo { return fields; }

// Keep each structured observation below the registry's 20k JSON clipping threshold,
// including escaping of arbitrary bytes in logs. Keep the newest diagnostics on overflow.
function page(result: JobResult, cursor: number): JobResult {
  const first = result.cursor - result.output.length;
  let output = result.output.slice(Math.max(0, cursor - first));
  let truncated = cursor < first;
  while (JSON.stringify(output).length > PAGE_LIMIT) {
    output = output.slice(Math.ceil(output.length / 4));
    truncated = true;
  }
  return { ...result, output, truncated };
}

/** Owns local process handles. Historical snapshots can be read, never used as process authority. */
export class ShellJobs {
  private readonly owned = new Map<string, OwnedJob>();
  private readonly directory: string;
  private closing = false;
  constructor(private workspace: string, home: string, private onChange: (session: string) => void) {
    this.directory = join(home, 'shell-jobs', createHash('sha256').update(resolve(workspace)).digest('hex'));
  }
  private folder(session: string): string { return join(this.directory, sessionId(session)); }
  private path(session: string, id: string): string {
    if (!UUID.test(id)) throw new Error('Unknown job');
    return join(this.folder(session), id + '.json');
  }
  private save(job: OwnedJob): void {
    const path = this.path(job.session, job.result.job_id);
    const temp = path + '.tmp';
    mkdirSync(this.folder(job.session), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temp, JSON.stringify(job.result), { mode: 0o600 });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
  private history(session: string, id: string): JobResult {
    const path = this.path(session, id);
    if (!existsSync(path)) throw new Error('Unknown job');
    const saved = JSON.parse(readFileSync(path, 'utf8')) as JobResult;
    if (saved.job_id !== id || typeof saved.output !== 'string' || !Number.isSafeInteger(saved.cursor)) throw new Error('Invalid job snapshot');
    // A foreign or past process owner may still be alive. Never signal its PID or rerun it.
    return saved.status === 'running' ? { ...saved, status: 'unknown' } : saved;
  }
  private local(session: string, id: string): OwnedJob | undefined {
    const job = this.owned.get(id);
    return job?.session === session ? job : undefined;
  }
  private shouldResume(job: OwnedJob): boolean {
    return job.yielded && job.published && !job.acknowledged && job.result.on_exit === 'resume'
      && ['succeeded', 'failed', 'timed_out'].includes(job.result.status);
  }
  /** An activity summary must never depend on historical snapshots or filesystem availability. */
  activity(): Map<string, { jobs: number; wakePending: boolean }> {
    const active = new Map<string, { jobs: number; wakePending: boolean }>();
    for (const job of this.owned.values()) {
      const running = job.result.status === 'running', pending = this.shouldResume(job);
      if (!running && !pending) continue;
      const state = active.get(job.session) ?? { jobs: 0, wakePending: false };
      if (running) state.jobs++;
      state.wakePending ||= pending;
      active.set(job.session, state);
    }
    return active;
  }
  deleteHistory(session: string): void {
    if (this.activity().has(session)) throw new Error('Session still has active jobs');
    const folder = this.folder(session);
    for (const path of [dirname(this.directory), this.directory, folder]) checkStorageDirectory(path);
    rmSync(folder, { recursive: true, force: true });
    for (const [key, job] of this.owned) if (job.session === session) this.owned.delete(key);
  }
  sessionsWithPending(): string[] {
    return [...new Set([...this.owned.values()].filter(job => this.shouldResume(job)).map(job => job.session))];
  }
  pending(session: string): JobResult[] {
    return [...this.owned.values()].filter(job => job.session === session && this.shouldResume(job)).map(job => page(job.result, 0));
  }
  // Arm continuation only after the running handle actually entered the assistant's history.
  publish(session: string, id: string): void {
    const job = this.local(session, id);
    if (!job || job.published || !job.yielded) return;
    job.published = true;
    if (this.shouldResume(job)) this.onChange(session);
  }
  acknowledge(session: string, id: string): void {
    const job = this.local(session, id);
    if (!job) return;
    const pending = this.shouldResume(job);
    job.acknowledged = true;
    if (pending) this.onChange(session);
  }
  private archivedIds(session: string): string[] {
    const folder = this.folder(session);
    if (!existsSync(folder)) return [];
    return readdirSync(folder).filter(file => file.endsWith('.json') && UUID.test(file.slice(0, -5))).map(file => file.slice(0, -5));
  }
  list(session: string): JobInfo[] {
    return this.archivedIds(session).map(id => {
      const job = this.local(session, id);
      const item = info(job?.result ?? this.history(session, id));
      if (job && this.shouldResume(job)) item.wake_pending = true;
      return item;
    }).sort((a, b) => b.started_at.localeCompare(a.started_at));
  }
  perSession(session: string, turnId: string): ShellJobTools {
    sessionId(session);
    return {
      start: (command, yieldMs, timeoutMs, onExit, signal) => this.start(session, turnId, command, yieldMs, timeoutMs, onExit, signal),
      wait: (id, cursor, waitMs, signal) => this.wait(session, id, cursor, waitMs, signal),
      cancel: id => this.cancel(session, id),
      discardUnpublished: () => {
        for (const job of this.owned.values()) {
          if (job.session === session && job.result.origin_turn_id === turnId && !job.published) this.stop(job);
        }
      },
    };
  }
  private async start(session: string, turnId: string, command: string, yieldMs: number, timeoutMs: number, onExit: OnExit, signal: AbortSignal): Promise<JobResult> {
    signal.throwIfAborted();
    duration(yieldMs, JOB_WAIT_LIMIT); duration(timeoutMs, JOB_TIMEOUT_LIMIT, 1);
    if (this.closing) throw new Error('Shell job host is closing');
    if (!['record', 'resume'].includes(onExit)) throw new Error('Invalid job completion setting');
    if ([...this.owned.values()].filter(job => job.result.status === 'running').length >= MAX_ACTIVE) throw new Error('Too many running shell jobs');
    if (this.owned.size >= MAX_OWNED) {
      // Another session may still be publishing its yielded handle. Its turn
      // explicitly discards any unpublished handles on exit.
      const old = [...this.owned.values()].find(job => job.result.status !== 'running'
        && (job.acknowledged || job.result.on_exit === 'record' || !job.yielded || job.result.status === 'cancelled'));
      if (!old) throw new Error('Too many undelivered shell jobs');
      this.owned.delete(old.result.job_id);
    }
    // Bound per-chat history as well as live process state. Retain all current delivery
    // candidates and unknown records which may still belong to a different host.
    if (this.archivedIds(session).length >= MAX_OWNED) {
      const old = this.list(session).reverse().find(item => {
        const owned = this.local(session, item.job_id);
        if (item.status === 'running') return false;
        if (item.status === 'unknown') return Date.now() - Date.parse(item.started_at) > JOB_TIMEOUT_LIMIT;
        return !owned || owned.acknowledged || item.on_exit === 'record' || !owned.yielded || item.status === 'cancelled';
      });
      if (!old) throw new Error('Shell job history is full of active or undelivered jobs');
      rmSync(this.path(session, old.job_id), { force: true });
      this.owned.delete(old.job_id);
    }
    const result: JobResult = {
      job_id: randomUUID(), origin_turn_id: turnId, command: command.slice(0, 500), status: 'running', on_exit: onExit,
      started_at: new Date().toISOString(), exit_code: null, signal: null, timed_out: false, output: '', cursor: 0, truncated: false,
    };
    const job: OwnedJob = { session, result, controller: new AbortController(), done: Promise.resolve(), yielded: false, published: false, acknowledged: false };
    this.save(job);
    this.owned.set(result.job_id, job);
    const append = (chunk: string): void => {
      result.cursor += chunk.length;
      result.output = (result.output + chunk).slice(-OUTPUT_LIMIT);
      result.truncated = result.cursor > result.output.length;
    };
    job.done = executeShell(command, this.workspace, timeoutMs, job.controller.signal, append).then(exit => {
      result.exit_code = exit.exitCode;
      result.signal = exit.signal;
      result.timed_out = exit.timedOut;
      result.status = exit.timedOut ? 'timed_out' : exit.exitCode === 0 ? 'succeeded' : 'failed';
    }, error => {
      result.status = job.controller.signal.aborted ? 'cancelled' : 'failed';
      if (result.status === 'failed') {
        job.acknowledged = true; // spawn failed before a command could run
        append(String(error));
      }
    }).then(() => {
      result.finished_at = new Date().toISOString();
      try { this.save(job); }
      catch (error) { append('\nCould not save terminal job state: ' + String(error)); }
      for (const done of this.waiters.get(result.job_id) ?? []) done();
      this.onChange(session);
    });
    this.onChange(session);
    try {
      const first = await this.wait(session, result.job_id, 0, yieldMs, signal);
      job.yielded = first.status === 'running';
      return first;
    } catch (error) {
      this.stop(job);
      throw error;
    }
  }
  private async wait(session: string, id: string, cursor: number, waitMs: number, signal: AbortSignal): Promise<JobResult> {
    signal.throwIfAborted();
    duration(cursor, Number.MAX_SAFE_INTEGER); duration(waitMs, JOB_WAIT_LIMIT);
    const job = this.local(session, id);
    const result = job?.result ?? this.history(session, id);
    if (cursor > result.cursor) throw new Error('Cursor is beyond current job output');
    if (job && result.status === 'running' && waitMs) {
      // A timer or AbortSignal must not leave a Promise reaction attached to a long-lived job on every poll.
      await new Promise<void>((resolveWait, reject) => {
        const done = (): void => { cleanup(); resolveWait(); };
        const abort = (): void => { cleanup(); reject(signal.reason); };
        const cleanup = (): void => {
          clearTimeout(timer); signal.removeEventListener('abort', abort); this.waiters.get(id)?.delete(done);
          if (this.waiters.get(id)?.size === 0) this.waiters.delete(id);
        };
        const timer = setTimeout(done, waitMs);
        let group = this.waiters.get(id);
        if (!group) { group = new Set(); this.waiters.set(id, group); }
        group.add(done);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    return page(result, cursor);
  }
  private readonly waiters = new Map<string, Set<() => void>>();
  private stop(job: OwnedJob): boolean {
    job.acknowledged = true;
    if (job.result.status !== 'running' || job.controller.signal.aborted) return false;
    job.controller.abort(new Error('Shell job cancelled'));
    return true;
  }
  cancel(session: string, id: string): boolean {
    const job = this.local(session, id);
    if (!job) return false;
    if (this.shouldResume(job)) {
      this.acknowledge(session, id);
      return true;
    }
    return job.result.status === 'running' && this.stop(job);
  }
  cancelTurn(session: string, turnId: string): void {
    for (const job of this.owned.values()) if (job.session === session && job.result.origin_turn_id === turnId) this.stop(job);
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const job of this.owned.values()) this.stop(job);
    await Promise.all([...this.owned.values()].map(job => job.done));
  }
}

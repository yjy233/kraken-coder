import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ShellJobs } from '../src/tools/jobs.js';

const signal = new AbortController().signal;
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'kraken-jobs-'));
  const home = join(dir, 'home');
  const jobs = new ShellJobs(dir, home, () => {});
  t.after(async () => { await jobs.close(); await rm(dir, { recursive: true, force: true }); });
  return { jobs, dir, home, bound: jobs.perSession('chat', 'origin') };
}

test('job exit wakes a long wait, handles output cursor, and arms continuation only after publication', { timeout: 5000 }, async t => {
  const { jobs, dir, bound } = await fixture(t);
  const start = await bound.start('printf before; while [ ! -f release ]; do sleep 0.02; done; printf after; exit 7', 0, 4500, 'resume', signal);
  assert.equal(start.status, 'running');
  let during;
  do {
    await new Promise(resolve => setTimeout(resolve, 10));
    during = await bound.wait(start.job_id, 0, 0, signal);
  } while (!during.output.includes('before'));
  const finish = bound.wait(start.job_id, during.cursor, 300_000, signal);
  await writeFile(join(dir, 'release'), '');
  const result = await finish;
  assert.equal(result.status, 'failed'); assert.equal(result.exit_code, 7); assert.equal(result.output, 'after');
  assert.deepEqual(jobs.sessionsWithPending(), []);
  jobs.publish('chat', start.job_id);
  assert.deepEqual(jobs.sessionsWithPending(), ['chat']);
  assert.equal(jobs.pending('chat')[0]?.output, 'beforeafter');
  jobs.acknowledge('chat', start.job_id); jobs.publish('chat', start.job_id);
  assert.deepEqual(jobs.pending('chat'), []);
});

test('session scopes, explicit cancellation and new ownership never rerun a job', async t => {
  const { jobs, bound, dir, home } = await fixture(t);
  const first = await bound.start('exec sleep 20', 0, 20_000, 'resume', signal);
  jobs.publish('chat', first.job_id);
  const foreign = jobs.perSession('other', 'different-turn');
  await assert.rejects(foreign.wait(first.job_id, 0, 0, signal), /Unknown job/);
  assert.equal(foreign.cancel(first.job_id), false);
  const afterRestart = new ShellJobs(dir, home, () => {});
  t.after(() => afterRestart.close());
  assert.equal(afterRestart.list('chat')[0]?.status, 'unknown');
  assert.equal(afterRestart.cancel('chat', first.job_id), false);
  jobs.cancelTurn('chat', 'different-turn');
  assert.equal((await bound.wait(first.job_id, 0, 0, signal)).status, 'running');
  jobs.cancelTurn('chat', 'origin');
  assert.equal((await bound.wait(first.job_id, 0, 1500, signal)).status, 'cancelled');
  assert.equal(afterRestart.list('chat')[0]?.status, 'cancelled');
  assert.deepEqual(afterRestart.sessionsWithPending(), []); assert.deepEqual(jobs.sessionsWithPending(), []);
});

test('timeout is independent of yielding, inline completion does not wake, escaped logs retain final diagnostics', { timeout: 5000 }, async t => {
  const { jobs, bound } = await fixture(t);
  const quick = await bound.start("node -e 'process.stdout.write(String.fromCharCode(0).repeat(30000) + \"DIAGNOSTIC\")'", 4500, 4500, 'resume', signal);
  assert.equal(quick.status, 'succeeded'); assert.equal(quick.truncated, true);
  assert.ok(quick.output.endsWith('DIAGNOSTIC')); assert.ok(JSON.stringify(quick).length < 20_000);
  jobs.publish('chat', quick.job_id); assert.deepEqual(jobs.pending('chat'), []);
  const long = await bound.start('exec sleep 20', 0, 100, 'record', signal);
  assert.equal(long.status, 'running');
  jobs.publish('chat', long.job_id);
  const terminal = await bound.wait(long.job_id, 0, 4500, signal);
  assert.equal(terminal.status, 'timed_out'); assert.equal(terminal.timed_out, true);
  assert.deepEqual(jobs.pending('chat'), []);
});

test('aborting a subsequent wait leaves the existing job running until host shutdown', async t => {
  const { jobs, bound } = await fixture(t);
  const first = await bound.start('exec sleep 20', 0, 20_000, 'record', signal);
  const controller = new AbortController();
  const wait = bound.wait(first.job_id, 0, 300_000, controller.signal);
  controller.abort(new Error('cancel wait'));
  await assert.rejects(wait, /cancel wait/);
  assert.equal((await bound.wait(first.job_id, 0, 0, signal)).status, 'running');
  await jobs.close();
  assert.equal((await bound.wait(first.job_id, 0, 0, signal)).status, 'cancelled');
});

test('cancelling a pending wake keeps the command exit status and publishes its removal', async t => {
  const { dir, home } = await fixture(t);
  const notices: string[] = [];
  const host = new ShellJobs(dir, home, session => { notices.push(session); });
  t.after(() => host.close());
  const bound = host.perSession('chat', 'origin');
  const started = await bound.start('exit 9', 0, 1000, 'resume', signal);
  host.publish('chat', started.job_id);
  await bound.wait(started.job_id, 0, 1000, signal);
  assert.equal(host.list('chat')[0]?.wake_pending, true);
  const before = notices.length;
  assert.equal(host.cancel('chat', started.job_id), true);
  assert.equal(notices.length, before + 1);
  const item = host.list('chat')[0];
  assert.ok(item); assert.equal(item.status, 'failed'); assert.equal(item.exit_code, 9);
  assert.equal(item.wake_pending, undefined);
  assert.equal(host.cancel('chat', started.job_id), false);
  assert.deepEqual(host.sessionsWithPending(), []);
});

test('a withheld or interrupted launch is reclaimed while an explicitly published sibling keeps running', async t => {
  const { jobs, bound } = await fixture(t);
  const kept = await bound.start('exec sleep 20', 0, 20_000, 'record', signal);
  jobs.publish('chat', kept.job_id);
  const hidden = await bound.start('exec sleep 20', 0, 20_000, 'resume', signal);
  bound.discardUnpublished();
  assert.equal((await bound.wait(hidden.job_id, 0, 2000, signal)).status, 'cancelled');
  assert.equal((await bound.wait(kept.job_id, 0, 0, signal)).status, 'running');
  assert.deepEqual(jobs.sessionsWithPending(), []);
});

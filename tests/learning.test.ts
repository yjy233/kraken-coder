import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { algorithms } from '../src/learning/index.js';
import { defaults } from '../src/config.js';
import { loopFixture, stages } from '../src/lab.js';
for (const mode of ['reference', 'learner'] as const) {
  test(`${mode}: a default turn can finish on its 2000th model request`, async () => {
    const calls = Array.from({ length: 1999 }, (_, i) => ({
      content: '', toolCalls: [{ id: 'step-' + i, name: 'echo', arguments: '{}' }],
    }));
    const { runtime, executions } = loopFixture([...calls, { content: 'done' }]);
    runtime.maxSteps = defaults.maxSteps;
    runtime.context = history => history.slice(-2);
    assert.equal(await algorithms(mode).runLoop([{ role: 'user', content: 'start' }], runtime), 'done');
    assert.equal(executions.length, 1999);
  });
  for (const [stage, cases] of stages.entries()) for (const entry of cases) {
    test(`${mode}/L${stage}: ${entry.name}`, async t => {
      const root = await mkdtemp(join(tmpdir(), 'kraken-test-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      await entry.run(algorithms(mode), root);
    });
  }
}

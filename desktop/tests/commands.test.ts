import assert from 'node:assert/strict';
import test from 'node:test';
import { commands, completion, parseCommand, suggestions } from '../renderer/commands.js';

test('client commands preserve the full goal, accept goal controls, and keep invalid args for validation', () => {
  assert.deepEqual(parseCommand(' /goal   检查 A\n并验证 B   '), { name: '/goal', args: '检查 A\n并验证 B' });
  for (const action of ['pause', 'resume', 'cancel']) {
    assert.deepEqual(parseCommand('/goal ' + action), parseCommand('/' + action));
  }
  assert.deepEqual(parseCommand('/goal resume work'), { name: '/goal', args: 'resume work' });
  assert.deepEqual(parseCommand('/delete more'), { name: '/delete', args: 'more' });
  assert.deepEqual(parseCommand('/archive'), { name: '/archive', args: '' });
});

test('file paths, unknown commands, slash-like prose and Demo inputs still reach the provider', () => {
  for (const message of ['/agents', '/files', '/read README.md', '/search TODO', '/skill example', '/fix',
    '/model/foo', '/usr/bin/env', '/archive.txt', '运行 /new', '/unknown', '/delete-me']) {
    assert.equal(parseCommand(message), undefined);
  }
});

test('palette matches command prefixes only, gives Demo-specific options and completes arguments', () => {
  assert.equal(commands(false).some(([name]) => name === '/files'), false);
  assert.deepEqual(suggestions('/fi', true).map(([name]) => name), ['/files', '/fix']);
  assert.deepEqual(suggestions('/fi', false), []);
  assert.deepEqual(suggestions('/goal ', true), []);
  assert.deepEqual(suggestions('a/goal', true), []);
  assert.equal(new Set(commands(true).map(([name]) => name)).size, commands(true).length);
  assert.equal(completion('/goal'), '/goal ');
  assert.equal(completion('/read'), '/read ');
  assert.equal(completion('/archive'), '/archive');
});

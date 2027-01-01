import assert from 'node:assert/strict';
import test from 'node:test';
import { commands, completion, insertSkill, parseCommand, skillQuery, skillSuggestions, suggestions } from '../renderer/commands.js';

test('client commands preserve the full goal, accept goal controls, and keep invalid args for validation', () => {
  assert.deepEqual(parseCommand(' /goal   检查 A\n并验证 B   '), { name: '/goal', args: '检查 A\n并验证 B' });
  for (const action of ['pause', 'resume', 'cancel']) {
    assert.deepEqual(parseCommand('/goal ' + action), parseCommand('/' + action));
  }
  assert.deepEqual(parseCommand('/goal resume work'), { name: '/goal', args: 'resume work' });
  assert.deepEqual(parseCommand('/delete more'), { name: '/delete', args: 'more' });
  assert.deepEqual(parseCommand('/archive'), { name: '/archive', args: '' });
  assert.deepEqual(parseCommand('/context'), { name: '/context', args: '' });
  for (const demo of [true, false]) assert.equal(suggestions('/cont', demo)[0]?.[0], '/context');
});

test('schedule management stays local for both Demo and online projects', () => {
  assert.deepEqual(parseCommand('/schedule'), { name: '/schedule', args: '' });
  assert.deepEqual(parseCommand('/schedule extra'), { name: '/schedule', args: 'extra' });
  for (const demo of [true, false]) assert.deepEqual(suggestions('/sch', demo).map(([name]) => name), ['/schedule']);
});

test('file paths, unknown commands, slash-like prose and Demo inputs still reach the provider', () => {
  for (const message of ['/agents', '/ask', '/files', '/read README.md', '/search TODO', '/skill example', '/fix',
    '/model/foo', '/usr/bin/env', '/archive.txt', '运行 /new', '/unknown', '/delete-me']) {
    assert.equal(parseCommand(message), undefined);
  }
});

test('palette matches command prefixes only, gives Demo-specific options and completes arguments', () => {
  assert.equal(parseCommand('/canvas', true), undefined);
  assert.equal(parseCommand('/canvas')?.name, '/canvas');
  assert.equal(commands(false).some(([name]) => name === '/files'), false);
  assert.deepEqual(suggestions('/fi', true).map(([name]) => name), ['/files', '/fix']);
  assert.deepEqual(suggestions('/fi', false), []);
  assert.deepEqual(suggestions('/ask', true).map(([name]) => name), ['/ask']);
  assert.deepEqual(suggestions('/ask', false), []);
  assert.deepEqual(suggestions('/goal ', true), []);
  assert.deepEqual(suggestions('a/goal', true), []);
  assert.equal(new Set(commands(true).map(([name]) => name)).size, commands(true).length);
  assert.equal(completion('/goal'), '/goal ');
  assert.equal(completion('/read'), '/read ');
  assert.equal(completion('/archive'), '/archive');
});

test('skills and plugins open locally, while Demo /skill continues to read a file', () => {
  assert.deepEqual(parseCommand('/skills'), { name: '/skills', args: '' });
  assert.deepEqual(parseCommand('/plugins'), { name: '/plugins', args: '' });
  assert.deepEqual(suggestions('/skill', true).map(([name]) => name), ['/skill', '/skills']);
  assert.deepEqual(suggestions('/skill', false).map(([name]) => name), ['/skills']);
  assert.equal(parseCommand('/skill local:name'), undefined);
});

test('skill completion follows identifier boundaries and can replace a partial mention in the middle', () => {
  for (const prefix of ['file$abc', '$$abc', '\\$abc', 'plain', '/skill name', '$abc ']) {
    assert.equal(skillQuery(prefix, prefix.length, false), undefined);
  }
  const prefix = '请用 $team-qa:r';
  const draft = prefix + 'ev 复核';
  const query = skillQuery(draft, prefix.length, false)!;
  assert.deepEqual(query, { query: 'team-qa:r', start: 3, end: prefix.length + 2, read: false });
  const edit = insertSkill(draft, 'team-qa:review', prefix.length, prefix.length, false);
  assert.equal(edit.text, '请用 $team-qa:review 复核');
  assert.equal(edit.text.slice(edit.caret), ' 复核');
  assert.equal(insertSkill('任务内容', 'review', 2, 2, false).text, '任务 $review 内容');
  assert.equal(insertSkill('替换这里', 'review', 0, 2, false).text, '$review 这里');
  assert.equal(insertSkill('/goal $rev', 'review', 10, 10, false).text, '/goal $review ');
});

test('Demo selection preserves commands and enables direct skill reads without a model', () => {
  assert.equal(insertSkill('', 'qa:test', 0, 0, true).text, '/skill qa:test');
  assert.equal(insertSkill('/skill qa:', 'qa:test', 10, 10, true).text, '/skill qa:test');
  assert.equal(insertSkill('/goal $', 'qa:test', 7, 7, true).text, '/goal /skill qa:test');
  assert.equal(insertSkill('保留草稿', 'qa:test', 4, 4, true).text, '保留草稿 $qa:test ');
});


test('exact matches rank before longer skills and namespaced partial matches', () => {
  const skills = ['qa:test', 'testcase', 'test', 'other'].map(name => ({ name, path: name, plugin: undefined, description: 'skill' }));
  assert.deepEqual(skillSuggestions(skills, 'test').map(([name]) => name), ['$test', '$testcase', '$qa:test']);
  assert.deepEqual(skillSuggestions(skills, 'QA:t'), [['$qa:test', 'skill']]);
});

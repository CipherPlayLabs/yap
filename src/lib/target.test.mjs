import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_NODE, NODE_KEY, normalizeNode, parseDaoTarget, savedNode, targetFromSearch } from './target.ts';

const dao = 'a'.repeat(43);

test('bare DAO IDs use the selected node and copied links preserve explicit nodes', () => {
  assert.deepEqual(parseDaoTarget(` ${dao} `, DEFAULT_NODE), { node: DEFAULT_NODE, dao });
  assert.deepEqual(parseDaoTarget(`https://yap.example/?dao=${dao}`, DEFAULT_NODE), { node: DEFAULT_NODE, dao });
  assert.deepEqual(parseDaoTarget(`https://yap.example/?dao=${dao}&node=https%3A%2F%2Fnode.example%2F`, DEFAULT_NODE), {
    node: 'https://node.example', dao,
  });
  for (const value of ['', 'token', 'javascript:alert(1)', 'https://yap.example/?dao=bad']) {
    assert.throws(() => parseDaoTarget(value, DEFAULT_NODE), /DAO link/);
  }
});

test('node settings validate URLs and normalize trailing slashes', () => {
  assert.equal(normalizeNode(' https://node.example/// '), 'https://node.example');
  for (const value of ['', 'https://', 'file:///tmp', 'https://user:secret@node.example', 'https://node.example/?x=1', 'https://node.example/#x']) {
    assert.throws(() => normalizeNode(value));
  }
});

test('node preference restores an explicit override and falls back safely', () => {
  let stored = null;
  globalThis.localStorage = { getItem: (key) => { assert.equal(key, NODE_KEY); return stored; } };
  assert.equal(savedNode(), DEFAULT_NODE);
  stored = 'https://node.example/';
  assert.equal(savedNode(), 'https://node.example');
  stored = 'invalid';
  assert.equal(savedNode(), DEFAULT_NODE);
  delete globalThis.localStorage;
  assert.equal(savedNode(), DEFAULT_NODE);
});

test('history target reads restore the DAO and node independently of proposal selection', () => {
  assert.deepEqual(targetFromSearch(`?dao=${dao}&node=https%3A%2F%2Fnode.example%2F&p=7`), {
    node: 'https://node.example', dao,
  });
  assert.deepEqual(targetFromSearch('?p=7', 'https://saved.example'), { node: 'https://saved.example', dao: '' });
  assert.deepEqual(targetFromSearch(`?dao=${dao}&node=invalid`, DEFAULT_NODE), { node: DEFAULT_NODE, dao });
});

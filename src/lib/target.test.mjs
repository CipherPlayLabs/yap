import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_NODE, hostOf, NODE_KEY, normalizeNode, parseDaoTarget, savedNode, targetFromSearch, trustedNodes,
} from './target.ts';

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

const trust = (...nodes) => (node) => nodes.includes(node);

test('history target reads restore the DAO and a trusted node independently of proposal selection', () => {
  assert.deepEqual(targetFromSearch(`?dao=${dao}&node=https%3A%2F%2Fnode.example%2F&p=7`, DEFAULT_NODE, trust('https://node.example')), {
    node: 'https://node.example', dao, ask: '',
  });
  assert.deepEqual(targetFromSearch('?p=7', 'https://saved.example', trust()), { node: 'https://saved.example', dao: '', ask: '' });
  assert.deepEqual(targetFromSearch(`?dao=${dao}&node=invalid`, DEFAULT_NODE, trust()), { node: DEFAULT_NODE, dao, ask: '' });
});

test('a link never silently picks the node: an untrusted one is asked about and nothing uses it', () => {
  const link = `?node=https%3A%2F%2Fevil.example&dao=${dao}&p=3`;
  assert.deepEqual(targetFromSearch(link, DEFAULT_NODE, trust(DEFAULT_NODE)), { node: DEFAULT_NODE, dao, ask: 'https://evil.example' });
  // Without a (valid) DAO a link's node opens nothing, so it is not even asked about.
  assert.deepEqual(targetFromSearch('?node=https%3A%2F%2Fevil.example', DEFAULT_NODE, trust()), { node: DEFAULT_NODE, dao: '', ask: '' });
  assert.deepEqual(targetFromSearch('?node=https%3A%2F%2Fevil.example&dao=junk', DEFAULT_NODE, trust()),
    { node: DEFAULT_NODE, dao: 'junk', ask: '' });
  // The saved node itself needs no answer.
  assert.deepEqual(targetFromSearch(`?node=${encodeURIComponent(DEFAULT_NODE + '/')}&dao=${dao}`, DEFAULT_NODE, trust()),
    { node: DEFAULT_NODE, dao, ask: '' });
});

test('the trust list is normalized, ordered, unique and skips what is not a node', () => {
  assert.deepEqual(trustedNodes('https://a.example/', undefined, 'https://b.example', 'https://a.example', '', 'nope', null),
    ['https://a.example', 'https://b.example']);
});

test('a node label hides only https://, so plain HTTP is visible', () => {
  assert.equal(hostOf('https://node.example'), 'node.example');
  assert.equal(hostOf('http://node.example/x'), 'http://node.example/x');
});

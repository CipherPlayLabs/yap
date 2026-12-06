import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bucketOf, matchesSearch, parseBucket, parseInfo, readDirectory, readRegistered, randomNonce, registerTags, withNonce,
} from './launchpad.ts';

const id = (s) => (s + 'x'.repeat(43)).slice(0, 43);
const YAPDAO = id('yapDAO');
const FROG = id('YaPFROG');
const TOKEN = id('TOKEN');
const row = (dao, n, extra = {}) => ({ id: dao, n, name: `DAO ${n}`, token: TOKEN, ticker: 'T', denomination: 6, registrant: id('ADMIN'), at: 5, ...extra });
// The exact text yap.lua publishes (test-lua.mjs prints it).
const INFO = '{"Buckets":16,"Configured":true,"Daos":2,"Device":"lua@5.3a","Featured":[{"dao":"' + YAPDAO
  + '","name":"Yap DAO"}],"FeaturedMax":24,"Gov":{"approved":"","code":"","dao":"' + YAPDAO
  + '","version":0,"wallet":true},"MaxDaos":4096,"Next":3,"Reference":"' + id('yapREF')
  + '","Revision":4,"Standard":"yap-launchpad/1","VanityPrefix":"yap"}';

test('bucketOf matches yap.lua (sum of bytes mod 16)', () => {
  assert.equal(bucketOf('a'.repeat(43)), (97 * 43) % 16);
  assert.equal(bucketOf(YAPDAO), [...YAPDAO].reduce((s, c) => s + c.charCodeAt(0), 0) % 16);
});

test('parseInfo reads the published yapinfo and refuses anything else', () => {
  const info = parseInfo(JSON.parse(INFO));
  assert.equal(info.Daos, 2);
  assert.equal(info.Next, 3);
  assert.deepEqual(info.Featured, [{ dao: YAPDAO, name: 'Yap DAO' }]);
  assert.deepEqual(info.Gov, { dao: YAPDAO, wallet: true });
  for (const bad of [null, '<!doctype html>', {}, { Standard: 'stake-dao/1', Daos: 0, Next: 1 },
    { Standard: 'yap-launchpad/1', Daos: 1.5, Next: 1 }, { Standard: 'yap-launchpad/1', Daos: '1', Next: 1 }]) {
    assert.equal(parseInfo(bad), null, JSON.stringify(bad));
  }
});

test('a featured entry with a bad id or name is dropped, the rest kept in order', () => {
  const info = parseInfo({ ...JSON.parse(INFO), Featured: [
    { dao: 'short', name: 'x' }, { dao: FROG, name: 'Frog' }, { dao: YAPDAO, name: 'n'.repeat(65) },
    { dao: YAPDAO, name: 'a\nb' }, null, { dao: YAPDAO, name: 'Yap DAO' }] });
  assert.deepEqual(info.Featured.map((f) => f.dao), [FROG, YAPDAO]);
});

test('parseBucket keeps only well-formed rows that belong to the bucket', () => {
  const b = bucketOf(YAPDAO);
  const wrong = [...Array(400)].map((_, i) => id(`yapW${i}`)).find((d) => bucketOf(d) !== b);
  const rows = parseBucket([row(YAPDAO, 1), row(wrong, 2), row(YAPDAO, 1.5), row(YAPDAO, 3, { token: 'x' }),
    row(YAPDAO, 4, { name: '' }), 'junk', null], b);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n, 1);
  assert.deepEqual(parseBucket({ not: 'an array' }, b), []);
  assert.deepEqual(parseBucket(null, b), []);
});

test('readDirectory reads yapinfo and all 16 buckets, newest first', async () => {
  const keys = [];
  const published = { yapinfo: JSON.parse(INFO), [`daos-${bucketOf(YAPDAO)}`]: [row(YAPDAO, 1)] };
  published[`daos-${bucketOf(FROG)}`] = [...(published[`daos-${bucketOf(FROG)}`] ?? []), row(FROG, 2)];
  const dir = await readDirectory(async (key) => { keys.push(key); return published[key] ?? null; });
  assert.equal(keys.length, 17);
  assert.deepEqual(dir.listed.map((r) => r.id), [FROG, YAPDAO]);
  assert.equal(await readDirectory(async () => null), null, 'no launchpad, no directory');
});

test('a DAO is verified only when the launchpad registers or features it', async () => {
  const published = { yapinfo: JSON.parse(INFO), [`daos-${bucketOf(FROG)}`]: [row(FROG, 2)] };
  const read = async (key) => published[key] ?? '<!DOCTYPE html><html></html>';
  assert.equal(await readRegistered(read, FROG), true, 'registered');
  assert.equal(await readRegistered(read, YAPDAO), true, 'featured');
  assert.equal(await readRegistered(read, id('yapSTRANGER')), false);
  // A row in the wrong bucket does not count, and a bad id is never looked up.
  const wrong = [...Array(400)].map((_, i) => id(`yapW${i}`)).find((d) => bucketOf(d) !== bucketOf(FROG));
  published[`daos-${bucketOf(FROG)}`].push(row(wrong, 3));
  assert.equal(await readRegistered(read, wrong), false);
  assert.equal(await readRegistered(async () => { throw new Error('read'); }, 'short'), false);
});

test('matchesSearch: name or ticker contains, id starts with', () => {
  const dao = { id: YAPDAO, name: 'Yap DAO', ticker: 'YAP' };
  for (const q of ['', '  ', 'yap', 'dao', 'Y', YAPDAO.slice(0, 6).toLowerCase()]) assert.ok(matchesSearch(q, dao), q);
  for (const q of ['frog', 'yap', YAPDAO.slice(3, 9)]) assert.ok(!matchesSearch(q, { ...dao, name: 'Other', ticker: 'OTH' }), q);
});

test('Register carries only the DAO id', () => {
  assert.deepEqual(registerTags(YAPDAO), [{ name: 'Action', value: 'Register' }, { name: 'Dao', value: YAPDAO }]);
  for (const bad of ['', 'short', `${YAPDAO}x`, 'y'.repeat(42) + '/']) assert.throws(() => registerTags(bad), /43-character/);
});

test('withNonce adds exactly the one line yap.lua runsReference accepts', () => {
  const code = '-- module\nfunction compute() end';
  const lua = /^\n-- nonce:[A-Za-z0-9_-]+\n?$/; // yap.lua: "^\n%-%- nonce:[A-Za-z0-9_-]+\n?$"
  for (let i = 0; i < 50; i += 1) {
    const out = withNonce(code);
    assert.ok(out.startsWith(code));
    assert.match(out.slice(code.length), lua);
  }
  assert.notEqual(withNonce(code), withNonce(code), 'two spawns are never byte-identical');
  assert.match(randomNonce(), /^[A-Za-z0-9_-]{16}$/);
  for (const bad of ['a b', 'a\n', '', 'é']) assert.throws(() => withNonce(code, bad), /nonce/);
});

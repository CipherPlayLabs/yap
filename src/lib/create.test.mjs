import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSequenced, createTags, ruleTags, tokenTags } from './create.ts';

const fields = {
  token: 'a'.repeat(43), name: 'Example DAO', ticker: 'EX', denomination: '6',
  threshold: '0', deposit: '0', votingDays: '7', quorum: '10', pass: '50', unstakeDays: '14', maxActive: '20',
};

test('default zero threshold and deposit produce valid spawn tags', () => {
  const tags = createTags(fields);
  assert.equal(tags['Proposal-Threshold'], '0');
  assert.equal(tags['Proposal-Deposit'], '0');
  assert.equal(tags['Voting-Period'], '604800000');
  assert.equal(tags['Dao-Name'], 'Example DAO');
  assert.equal('Dao-Admin' in tags, false);
});

test('amount conversion is exact up to the contract boundary', () => {
  assert.equal(ruleTags({ ...fields, threshold: '9007199254.740991' })['Proposal-Threshold'], '9007199254740991');
  for (const threshold of ['9007199254.740992', '0.0000001', '-1', '1e3', '']) {
    assert.throws(() => ruleTags({ ...fields, threshold }));
  }
  assert.equal(ruleTags({ ...fields, denomination: '18', deposit: '0.000000000000000001' })['Proposal-Deposit'], '1');
});

test('all exposed rule ranges reject invalid immutable definitions', () => {
  for (const [key, values] of Object.entries({
    votingDays: ['0', '0.0001', '366', '0.000000001'],
    unstakeDays: ['-1', '366'], quorum: ['100.01', '0.001'], pass: ['100', '50.001'],
    maxActive: ['0', '101', '1.5'], denomination: ['-1', '19', '1.1'],
    deposit: ['9007199254.740992', '-1'],
  })) for (const value of values) assert.throws(() => ruleTags({ ...fields, [key]: value }), `${key}=${value}`);
  const tags = ruleTags({ ...fields, votingDays: '365', unstakeDays: '0', quorum: '100', pass: '99.99', maxActive: '1' });
  assert.equal(tags['Pass-Bps'], '9999');
  assert.equal(tags['Unstake-Delay'], '0');
  assert.equal(tags['Max-Active-Proposals'], '1');
});

test('only a sequenced token can back a DAO', () => {
  assertSequenced({ ProcessTransferProtocol: 'sequenced-v1' });
  for (const info of [null, {}, { ProcessTransferProtocol: 'legacy' }]) assert.throws(() => assertSequenced(info), /sequenced/);
});

test('token validation includes UTF-8 name bytes and denomination bounds', () => {
  assert.equal(tokenTags({ ...fields, name: 'é'.repeat(32) })['Dao-Name'], 'é'.repeat(32));
  assert.throws(() => tokenTags({ ...fields, name: 'é'.repeat(33) }), /64 UTF-8 bytes/);
  assert.equal(tokenTags({ ...fields, name: 'TEST-Old' })['Dao-Name'], 'TEST-Old', 'no prefix is added or removed');
  assert.throws(() => tokenTags({ ...fields, name: 'a\nb' }), /control characters/);
  assert.throws(() => tokenTags({ ...fields, ticker: 'T'.repeat(33) }), /32 UTF-8 bytes/);
  assert.throws(() => tokenTags({ ...fields, denomination: '19' }), /Decimals/);
  assert.throws(() => tokenTags({ ...fields, name: '   ' }), /name/);
  assert.throws(() => tokenTags({ ...fields, token: 'invalid' }), /token process ID/);
});

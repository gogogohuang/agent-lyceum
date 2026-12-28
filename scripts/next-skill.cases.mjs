import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextSkill } from './next-skill.mjs';

const MAX = Number.MAX_SAFE_INTEGER;

test('first release keeps the checked-in version for every keyword', () => {
  for (const bump of ['patch', 'minor', 'major']) {
    assert.equal(nextSkill('0.1.0', null, bump), '0.1.0');
  }
});

test('first release accepts only a matching explicit version', () => {
  assert.equal(nextSkill('0.1.0', null, '0.1.0'), '0.1.0');
  assert.throws(() => nextSkill('0.1.0', null, '0.2.0'), /first release/);
  assert.throws(() => nextSkill('0.1.0', null, '0.0.9'), /first release/);
});

test('subsequent bumps are computed from latest', () => {
  assert.equal(nextSkill('1.2.3', '1.2.3', 'patch'), '1.2.4');
  assert.equal(nextSkill('1.2.3', '1.2.3', 'minor'), '1.3.0');
  assert.equal(nextSkill('1.2.3', '1.2.3', 'major'), '2.0.0');
});

test('source behind latest still bumps from latest', () => {
  assert.equal(nextSkill('0.1.0', '0.4.2', 'patch'), '0.4.3');
  assert.equal(nextSkill('0.1.0', '0.4.2', 'minor'), '0.5.0');
  assert.equal(nextSkill('0.1.0', '0.4.2', '0.6.0'), '0.6.0');
});

test('staged source must exactly equal the target', () => {
  assert.equal(nextSkill('0.2.0', '0.1.0', 'minor'), '0.2.0');
  assert.equal(nextSkill('0.3.0', '0.1.0', '0.3.0'), '0.3.0');
  assert.throws(() => nextSkill('0.2.0', '0.1.0', 'patch'), /ambiguous/);
  assert.throws(() => nextSkill('0.2.0', '0.1.0', 'major'), /ambiguous/);
  assert.throws(() => nextSkill('0.2.0', '0.1.0', '0.3.0'), /ambiguous/);
});

test('explicit downgrades and re-releases are rejected', () => {
  assert.throws(() => nextSkill('1.0.0', '1.0.0', '0.9.9'), /greater than latest/);
  assert.throws(() => nextSkill('1.0.0', '1.0.0', '1.0.0'), /greater than latest/);
  assert.throws(() => nextSkill('1.1.0', '1.0.0', '0.9.0'), /greater than latest/);
});

test('components compare numerically, not lexically', () => {
  assert.equal(nextSkill('0.9.0', '0.9.0', '0.10.0'), '0.10.0');
  assert.equal(nextSkill('0.9.0', '0.10.0', 'patch'), '0.10.1');
  assert.throws(() => nextSkill('0.10.0', '0.10.0', '0.9.0'), /greater than latest/);
});

test('invalid versions are rejected in every position', () => {
  const invalid = [
    '', '1', '1.2', '1.2.3.4', 'v1.2.3', 'skill-v1.2.3', '01.2.3', '1.02.3', '1.2.03',
    '-1.2.3', '1.2.3-rc.1', '1.2.3+build', ' 1.2.3', '1.2.3\n', '1.x.0', 123, undefined, {},
  ];
  for (const value of invalid) {
    assert.throws(() => nextSkill(value, '1.0.0', 'patch'), TypeError);
    assert.throws(() => nextSkill('1.0.0', value, 'patch'), TypeError);
    assert.throws(() => nextSkill('1.0.0', '1.0.0', value), TypeError);
  }
  assert.throws(() => nextSkill(null, null, 'patch'), TypeError);
  assert.throws(() => nextSkill('1.0.0', '1.0.0', null), TypeError);
});

test('unknown bump keywords are rejected', () => {
  for (const bump of ['Minor', 'prerelease', 'latest', 'patch ']) {
    assert.throws(() => nextSkill('0.1.0', null, bump), TypeError);
    assert.throws(() => nextSkill('0.1.0', '0.1.0', bump), TypeError);
  }
});

test('unsafe integers and overflowing bumps are rejected', () => {
  const edge = `1.0.${MAX}`;
  assert.throws(() => nextSkill('9007199254740992.0.0', null, 'patch'), RangeError);
  assert.throws(() => nextSkill(edge, edge, 'patch'), RangeError);
  assert.equal(nextSkill(edge, edge, 'minor'), '1.1.0');
});

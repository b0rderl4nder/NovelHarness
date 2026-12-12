import test from 'node:test';
import assert from 'node:assert/strict';
import { preferredDraft, settledRecord, updatedRecord } from '../pages/public/novel-assets/draft-cache.mjs';
test('settling a saved version rebases only newer local input from the same page and baseline', () => {
  const previousHash = 'a'.repeat(64),
    hash = 'b'.repeat(64),
    owner = 'page-a';
  const pending = {
    key: 'doc',
    owner,
    hash: previousHash,
    baseText: '旧基线',
    text: '保存期间输入的新稿',
    unknown: true,
  };
  const saved = { previousHash, hash, text: '刚保存的旧稿' };
  assert.deepEqual(settledRecord(pending, saved, owner), { ...pending, hash, baseText: saved.text });
  assert.equal(pending.hash, previousHash);
  assert.equal(settledRecord({ ...pending, text: saved.text }, saved, owner), null);
  assert.equal(settledRecord(pending, saved, 'another-page'), pending);
  assert.equal(settledRecord({ ...pending, hash }, saved, owner).baseText, pending.baseText);
  assert.equal(settledRecord(undefined, saved, owner), undefined);
});

const baseline = {
  key: 'novel-unsubmitted:b-test:chapters/1.md',
  hash: 'c'.repeat(64),
  baseText: '第一版',
};
test('independent chapter edits survive a second tab saving and clean checkpoints', () => {
  const a = { ...baseline, owner: 'a', text: '甲页修改', manualSave: true };
  const b = { ...baseline, owner: 'b', text: '乙页修改' };
  const both = updatedRecord(a, b);
  assert.deepEqual(preferredDraft(both, 'a'), a);
  assert.deepEqual(preferredDraft(both, 'b'), b);
  assert.deepEqual(preferredDraft(both, 'reload-a', 'a'), a);
  const newer = { ...a, text: '甲页更新' };
  const latest = updatedRecord(both, newer);
  assert.deepEqual(latest.alternatives, [b]);
  const saved = { previousHash: b.hash, hash: 'b'.repeat(64), text: b.text };
  assert.deepEqual(settledRecord(latest, saved, 'b'), newer);
  const clean = updatedRecord(a, { ...b, text: b.baseText });
  assert.deepEqual(preferredDraft(clean, 'b'), a);
  assert.equal(settledRecord(a, { ...saved, text: a.text }, 'a'), null);
});

test('reload replaces only the draft actually read and retains the explicit-save requirement', () => {
  const original = { ...baseline, owner: 'a', text: '已载入的历史稿', manualSave: true };
  const resumed = { ...original, owner: 'a2', text: '修改后的历史稿' };
  assert.deepEqual(updatedRecord(original, resumed, original), resumed);
  const concurrent = { ...original, text: '原页面另有修改' };
  const forked = updatedRecord(concurrent, resumed, original);
  assert.deepEqual(forked.alternatives, [concurrent]);
  const saved = { previousHash: original.hash, hash: 'd'.repeat(64), text: '保存期间的旧稿' };
  const rebased = settledRecord(forked, saved, resumed.owner);
  assert.equal(rebased.manualSave, true);
  assert.equal(rebased.baseText, saved.text);
  assert.deepEqual(rebased.alternatives, [concurrent]);
});

test('cache updates fail closed on corrupted alternate recovery records', () => {
  const a = { ...baseline, owner: 'a', text: '正常内容' };
  assert.throws(() => updatedRecord({ ...a, alternatives: [{}] }, a), /损坏/);
});

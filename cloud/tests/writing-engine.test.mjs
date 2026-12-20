import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareEngine, withWritingBudget } from '../official/novel/writing-engine.mjs';
import { reviewLastReply } from '../pages/public/novel-assets/writing-settings.mjs';

test('one engine per private host, stale writes, cancellation and rollback after interrupted boot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'novel-engine-'));
  try {
    const start = () => prepareEngine(home, join(home, 'missing'));
    const app = await start();
    await app.ready('enabled');
    assert.equal(app.status().active, 'purge');
    await assert.rejects(app.schedule('n', 'purge'));
    await assert.rejects(app.schedule('invalid', 'purge'));
    await app.schedule('none', 'purge');
    await assert.rejects(app.schedule('purge', 'purge'));
    assert.equal(app.status().active, 'purge');
    await app.schedule('purge', 'none');
    await app.schedule('none', 'purge');
    assert.equal((await start()).mode, 'removed');
    const fallback = await start();
    assert.equal(fallback.mode, 'enabled');
    await fallback.ready('enabled');
    await fallback.schedule('none', 'purge');
    const disabled = await start();
    await disabled.ready('removed');
    assert.equal((await start()).mode, 'removed');
    await writeFile(join(home, 'writing-engine.json'), JSON.stringify({ active: 'purge', next: 'n' }));
    const unavailable = await start();
    assert.equal(unavailable.mode, 'enabled');
    assert.equal(unavailable.classifySource, undefined);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('writing budget honors explicit limits and other providers', () => {
  const floor = (config) => ({ ...config, maxTokens: 32768 });
  const deepseek = { provider: 'deepseek-official', reasoningEffort: 'high' };
  assert.deepEqual(withWritingBudget(deepseek, floor), { ...deepseek, maxTokens: 32768 });
  for (const config of [{ ...deepseek, maxTokens: 512 }, { provider: 'different' }])
    assert.equal(withWritingBudget(config, floor), config);
});

test('only review a completed final assistant reply and ignore tool output', () => {
  const event = (type, data = {}) => ({ event: { type, data: { turn: 1, ...data } } });
  const done = event('turn/end', { reason: { kind: 'completed' } });
  const reply = event('assistant/message', { message: { content: [{ type: 'text', text: '例句' }] } });
  let calls = 0;
  const classify = (text) => {
    calls++;
    assert.equal(text, '例句');
    return { verdict: 'fallback' };
  };
  assert.equal(reviewLastReply([reply, done, event('turn/start')], classify), '');
  assert.equal(reviewLastReply([reply, event('turn/end', { reason: { kind: 'error' } })], classify), '');
  assert.equal(reviewLastReply([event('tool/result'), done], classify), '');
  assert.ok(reviewLastReply([reply, done], classify));
  assert.equal(calls, 1);
});

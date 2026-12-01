import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import attachmentLocal from '@deepseek-ai/dsh-attachment-local';
import { portableBookBackup } from './portable-backup.mjs';

const sourceId = 'b-' + '1'.repeat(32),
  otherId = 'b-' + '2'.repeat(32);
const novel = (id) => '/workspace/novels/' + id;

async function fixture(root) {
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const context = new Context();
  await context
    .plugin(jsonl, { root: join(home, 'sessions'), compression: 'none', listConcurrency: 1 })
    .await();
  await context.plugin(attachmentLocal, { dshHome: home, imageCompressionConcurrency: 1 }).await();
  const persistence = context.get('sessionPersistence'),
    attachments = context.get('attachments');
  const mounted = Object.fromEntries(
    ['lstatSync', 'readdirSync', 'readFileSync', 'mkdirSync', 'writeFileSync'].map((name) => [
      name,
      (path, ...args) => fs[name](join(root, path), ...args),
    ]),
  );
  fs.mkdirSync(join(root, 'workspace/novels'), { recursive: true });
  const agents = [],
    host = {
      activeTurns: new Map(),
      sessions: {
        context: {
          get: (name) => (name === 'agents' ? { list: () => agents } : { get: () => novel(sourceId) }),
        },
      },
    };
  const readIdentity = (id) => JSON.parse(mounted.readFileSync(novel(id) + '/book.json'));
  return {
    context,
    mounted,
    persistence,
    attachments,
    agents,
    backup: portableBookBackup({
      fs: mounted,
      db: { transactionSync: (fn) => fn() },
      host,
      home,
      persistence,
      attachments,
      readIdentity,
    }),
  };
}

test('book round trip keeps native conversation, attachments and manuscript history inside a new space', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'novel-portable-fixture-'));
  const source = await fixture(join(temp, 'source')),
    target = await fixture(join(temp, 'target'));
  try {
    for (const id of [sourceId, otherId]) {
      const dir = novel(id);
      source.mounted.mkdirSync(dir + '/.novel-history', { recursive: true });
      source.mounted.mkdirSync(dir + '/chapters');
      source.mounted.writeFileSync(
        dir + '/book.json',
        JSON.stringify({
          format: 'novel-harness-book-v1',
          id,
          root: dir,
          title: id === sourceId ? '可恢复的小说' : '另一部小说',
          files: [],
        }),
      );
      source.mounted.writeFileSync(dir + '/chapters/001.txt', '旧仓库的最新正文。');
      source.mounted.writeFileSync(dir + '/.novel-history/previous.md', '旧版本。');
    }
    const binary = Buffer.from([0xff, 0, 0x10, 0x35]);
    const ref = await source.attachments.saveFile({ data: binary, name: 'sample.bin' });
    const image = await source.attachments.saveImage({
      mediaType: 'image/png',
      data: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAO0lEQVRIiWMoqjxHU8QwakHlaBCdG01FRaMZ7dxoUVE0WppWjlY4RaNVZuVoq+LcaMOrcrTpeG5Qt64BTsnkW6RZqEEAAAAASUVORK5CYII=',
        'base64',
      ),
    });
    const eventRows = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          id: 'fixture-message',
          role: 'user',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '记住旧稿。' },
            { type: 'file', attachment: ref },
            { type: 'image', attachment: image },
          ],
        },
      },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const events = eventRows.map((row, seq) => ({ ...row, seq, time: 1 + seq }));
    for (const [id, book] of [
      ['session-fixture', sourceId],
      ['session-excluded', otherId],
    ]) {
      const handle = await source.persistence.create({
        id,
        version: 4,
        createdAt: 1,
        cwd: novel(book),
        isSeeded: false,
      });
      try {
        await handle.append(events);
        await handle.flush();
      } finally {
        await handle.close();
      }
    }
    source.agents.push({ status: 'running', session: {} });
    await assert.rejects(source.backup.capture(sourceId), { status: 409 });
    source.agents.length = 0;
    const archive = JSON.parse(await source.backup.capture(sourceId));
    assert.equal(archive.sessions.length, 1);
    assert.equal(archive.images.length, 2);
    assert.equal(archive.sessions[0].header.id, 'session-fixture');
    const invalid = structuredClone(archive);
    invalid.files[0].data = 'dGFtcGVy';
    await assert.rejects(target.backup.restore(invalid), { status: 400 });
    assert.equal((await target.persistence.list()).length, 0);
    const { book } = await target.backup.restore(archive);
    assert.notEqual(book.id, sourceId);
    assert.equal(target.mounted.readFileSync(book.root + '/chapters/001.txt', 'utf8'), '旧仓库的最新正文。');
    assert.equal(target.mounted.readFileSync(book.root + '/.novel-history/previous.md', 'utf8'), '旧版本。');
    const [session] = await target.persistence.list();
    assert.equal(session.header.cwd, book.root);
    assert.notEqual(session.header.id, 'session-fixture');
    const handle = await target.persistence.open(session.header.id, 'read');
    try {
      assert.deepEqual((await handle.read()).events, archive.sessions[0].events);
    } finally {
      await handle.close();
    }
    const saved = [];
    for await (const chunk of target.attachments.readFileStream(ref)) saved.push(chunk);
    assert.deepEqual(Buffer.concat(saved), binary);
    assert.deepEqual(
      (await target.attachments.readImage(image)).data,
      (await source.attachments.readImage(image)).data,
    );
    target.mounted.writeFileSync(book.root + '/chapters/001.txt', '恢复后的改动。');
    assert.equal((await target.backup.restore(archive)).alreadyImported, true);
    assert.equal(target.mounted.readFileSync(book.root + '/chapters/001.txt', 'utf8'), '恢复后的改动。');
  } finally {
    await source.context.fiber.dispose();
    await target.context.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});

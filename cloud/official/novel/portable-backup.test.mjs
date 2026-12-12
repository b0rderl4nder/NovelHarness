import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { Context } from '@deepseek-ai/cordis';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import attachmentLocal from '@deepseek-ai/dsh-attachment-local';
import { portableBookBackup } from './portable-backup.mjs';
import { createCharacterVisuals, visualCharacter } from './character-visuals.mjs';
import { ensureComfyJobs } from './comfy-jobs.mjs';
import { restoreBookReferences } from './portable-backup-references.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sign = ({ integrity, ...payload }) => ({ ...payload, integrity: sha(JSON.stringify(payload)) });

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
  const sql = new Database(':memory:');
  context.effect(() => () => sql.close());
  const db = {
    transactionSync: (fn) => sql.transaction(fn)(),
    one: (query, ...args) => sql.prepare(query).get(...args),
    all: (query, ...args) => sql.prepare(query).all(...args),
    run: (query, ...args) => sql.prepare(query).run(...args),
  };
  return {
    db,
    context,
    mounted,
    persistence,
    attachments,
    agents,
    backup: portableBookBackup({
      fs: mounted,
      db,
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
    const old = structuredClone(archive);
    delete old.visuals;
    assert.equal((await target.backup.restore(sign(old))).alreadyImported, false);
  } finally {
    await source.context.fiber.dispose();
    await target.context.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});

test('restore remaps book records and sessions without replacing manuscript or task prose', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'novel-portable-links-'));
  const { mounted, backup, persistence, context } = await fixture(temp);
  try {
    const root = novel(sourceId);
    const session = 'session-fixture';
    const trash = '1788876543210-' + randomUUID();
    const proposal = randomUUID();
    const revision = sha(JSON.stringify([session, 1, 0, 1]));
    const write = (path, record) => mounted.writeFileSync(root + '/' + path, JSON.stringify(record));
    for (const folder of ['', '/.novel-trash', '/.novel-revisions', '/drafts', '/chapters'])
      mounted.mkdirSync(root + folder);
    write('book.json', { format: 'novel-harness-book-v1', id: sourceId, root, title: '原书', files: [] });
    write('.novel-trash/' + trash + '.json', {
      format: 'novel-content-action-v1',
      id: trash,
      bookId: sourceId,
      title: sourceId,
    });
    write('.novel-revisions/' + revision + '.json', {
      version: 1,
      id: revision,
      bookId: sourceId,
      changes: [],
    });
    write('drafts/' + proposal + '.proposal.json', {
      version: 1,
      id: proposal,
      draft: 'drafts/' + proposal + '.md',
      originSessionId: session,
      writerSessionId: session,
      agentRequest: { actor: session, instruction: session },
    });
    const prose = JSON.stringify({ bookId: sourceId, title: '原稿中提到 ' + root });
    mounted.writeFileSync(root + '/chapters/001.md', prose);
    const taskHeader = (bookId) =>
      JSON.stringify({ kind: 'chapter', bookId, instruction: prose, proposalId: proposal });
    const task = (bookId) => '[novel-task:v2]\n' + taskHeader(bookId) + '\n[/novel-task]\n' + prose;
    const handle = await persistence.create({
      id: session,
      version: 4,
      createdAt: 1,
      cwd: root,
      isSeeded: false,
    });
    const call = { name: 'novel_proposal_submit', arguments: '{}' };
    const receipt = {
      bookId: sourceId,
      proposalId: proposal,
      revisionRound: { bookId: sourceId, id: revision, count: 1 },
    };
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          id: 'sample',
          role: 'user',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: task(sourceId) },
            { type: 'text', text: prose },
          ],
        },
      },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: {
            id: 'response',
            role: 'assistant',
            source: { kind: 'model', provider: 'fixture', model: 'fixture' },
            content: [{ type: 'tool-call', id: 'x', ...call }],
          },
        },
      },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'x', ...call } },
      {
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'receipt',
            role: 'tool',
            source: { kind: 'tool', callId: 'x' },
            toolCallId: 'x',
            content: [{ type: 'text', text: JSON.stringify(receipt) }],
          },
        },
      },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ].map((row, seq) => ({ ...row, seq, time: 1 + seq }));
    try {
      await handle.append(events);
      await handle.flush();
    } finally {
      await handle.close();
    }
    const archive = JSON.parse(await backup.capture(sourceId));
    const { book } = await backup.restore(archive);
    const read = (path) => JSON.parse(mounted.readFileSync(book.root + '/' + path, 'utf8'));
    const copy = (await persistence.list()).find(({ header }) => header.cwd === book.root);
    const copyId = copy.header.id;
    const copyRevision = sha(JSON.stringify([copyId, 1, 0, 1]));
    assert.equal(read('.novel-trash/' + trash + '.json').bookId, book.id);
    assert.equal(read('.novel-trash/' + trash + '.json').title, sourceId);
    assert.equal(read('.novel-revisions/' + copyRevision + '.json').bookId, book.id);
    assert.equal(read('.novel-revisions/' + copyRevision + '.json').id, copyRevision);
    assert.equal(mounted.readFileSync(book.root + '/chapters/001.md', 'utf8'), prose);
    const record = read('drafts/' + proposal + '.proposal.json');
    assert.equal(record.originSessionId, copyId);
    assert.equal(record.writerSessionId, copyId);
    assert.deepEqual(record.agentRequest, { actor: copyId, instruction: session });
    const reopened = await persistence.open(copyId, 'read');
    try {
      const restoredEvents = (await reopened.read()).events;
      const { content } = restoredEvents[2].data;
      assert.equal(content[0].text, task(book.id));
      assert.equal(content[1].text, prose);
      assert.deepEqual(JSON.parse(restoredEvents[5].data.message.content[0].text), {
        bookId: book.id,
        proposalId: proposal,
        revisionRound: { bookId: book.id, id: copyRevision, count: 1 },
      });
      assert.equal(archive.sessions[0].events[2].data.content[0].text, task(sourceId));
    } finally {
      await reopened.close();
    }
  } finally {
    await context.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});

test('only recognized tool receipts acquire copy IDs and unfinished work is not resumed', () => {
  const first = randomUUID(),
    second = randomUUID(),
    pending = randomUUID();
  const remap = restoreBookReferences({
    sourceId,
    id: otherId,
    contents: new Map(),
    sessionIds: new Map(),
    sessions: [],
    jobIds: new Map([[first, second]]),
  });
  const receipt = (name, jobId) => {
    const result = {
      bookId: sourceId,
      task: {
        book: { id: sourceId, root: novel(sourceId) },
        target: { path: novel(sourceId) + '/chapters/1.md' },
        references: [{ path: novel(sourceId) + '/canon.json', excerpt: novel(sourceId) }],
      },
      jobId,
      status: 'queued',
      progressCallId: 'old',
      revisionRound: { bookId: sourceId, id: 'f'.repeat(64) },
      caption: sourceId,
    };
    const events = [
      { type: 'tool/call', data: { callId: 'x', name } },
      {
        type: 'tool/result',
        data: { message: { toolCallId: 'x', content: [{ type: 'text', text: JSON.stringify(result) }] } },
      },
    ];
    return JSON.parse(remap(events)[1].data.message.content[0].text);
  };
  const copied = receipt('novel_generate_image', first);
  assert.equal(copied.bookId, otherId);
  assert.equal(copied.jobId, second);
  assert.equal(copied.caption, sourceId);
  assert.equal(copied.progressCallId, undefined);
  assert.equal(receipt('novel_generate_image', pending).jobId, undefined);
  assert.equal(receipt('novel_generate_image', pending).status, 'unavailable');
  assert.equal(receipt('novel_proposal_submit', first).revisionRound.bookId, otherId);
  const task = receipt('novel_proposal_prepare', first).task;
  assert.deepEqual(task.book, { id: otherId, root: novel(otherId) });
  assert.equal(task.target.path, novel(otherId) + '/chapters/1.md');
  assert.deepEqual(task.references, [{ path: novel(otherId) + '/canon.json', excerpt: novel(sourceId) }]);
  assert.equal(receipt('read', first).bookId, sourceId);
});

test('character variants, old crops and ordered gallery batches are copied without live jobs or settings', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'novel-portable-gallery-'));
  const source = await fixture(join(temp, 'source')),
    target = await fixture(join(temp, 'target'));
  try {
    const root = novel(sourceId);
    source.mounted.mkdirSync(root + '/illustrations', { recursive: true });
    source.mounted.writeFileSync(
      root + '/book.json',
      JSON.stringify({
        format: 'novel-harness-book-v1',
        id: sourceId,
        root,
        title: '插图',
        files: [],
      }),
    );
    const dims = { width: 960, height: 640 };
    const paths = ['A', 'B', 'C'].map((label) => {
      const bytes = JSON.stringify({
        format: 'novel-illustration-v1',
        ...dims,
        label,
        data: 'data:image/webp;base64,' + Buffer.from('RIFF0000WEBP00000000' + label).toString('base64'),
      });
      const path = 'illustrations/' + sha(bytes) + '.json';
      source.mounted.writeFileSync(root + '/' + path, bytes);
      return path;
    });
    const portraits = createCharacterVisuals(source.db);
    for (const type of ['legacy', 'realistic', 'anime']) {
      const who = visualCharacter('任青', type);
      let current = portraits.record(sourceId, who, paths);
      for (const imagePath of paths.slice(0, 2)) {
        current = portraits.choose(sourceId, { ...current, imagePath }, () => {});
        portraits.saveReferenceViews(sourceId, who, imagePath, { close_up: [0, 0, 300, 500] }, dims);
      }
    }
    portraits.record(otherId, visualCharacter('别书'), paths);
    ensureComfyJobs(source.db);
    const secret = 'test-only-private-connection';
    const add = (book, caption, images, sheet) => {
      const id = randomUUID();
      source.db.run(
        'INSERT INTO novel_comfy_jobs(id,book,call_id,revision,caption,images,recipe,connection,prompt_id) VALUES (?,?,?,?,?,?,?,?,?)',
        id,
        book,
        id,
        'original',
        caption,
        images && JSON.stringify(images.map((imagePath) => ({ imagePath, label: caption }))),
        JSON.stringify({ characterSheet: sheet, privateConfig: secret }),
        secret,
        'prompt-' + id,
      );
      return id;
    };
    const job = add(sourceId, '第一批', paths, visualCharacter('任青', 'anime'));
    add(sourceId, '第二批', [paths[2]]);
    add(sourceId, '排队中', null);
    add(otherId, '别书', [paths[1]]);
    const raw = await source.backup.capture(sourceId);
    assert.doesNotMatch(raw, /test-only-private-connection|prompt-|排队中|别书/);
    const archive = JSON.parse(raw);
    assert.equal(archive.visuals.views.length, 6);
    assert.equal(archive.visuals.batches.length, 2);
    for (const corrupt of [
      ({ characters }) => (characters[0].chosen = 'illustrations/' + '1'.repeat(64) + '.json'),
      ({ views }) => (views[0].views.close_up = [0, 0, 1, 1]),
      ({ batches }) => (batches[0].images[0].imagePath = '../other-book'),
      ({ batches }) => (batches[1].id = batches[0].id),
    ]) {
      const bad = structuredClone(archive);
      corrupt(bad.visuals);
      await assert.rejects(target.backup.restore(sign(bad)), { status: 400 });
      assert.deepEqual(target.mounted.readdirSync('/workspace/novels'), []);
    }
    const { book } = await target.backup.restore(archive);
    assert.deepEqual(createCharacterVisuals(target.db).list(book.id), portraits.list(sourceId));
    assert.equal(
      target.db.all('SELECT * FROM novel_character_reference_views WHERE book=?', book.id).length,
      6,
    );
    const rows = target.db.all('SELECT * FROM novel_comfy_jobs ORDER BY rowid');
    assert.deepEqual(
      rows.map(({ caption }) => caption),
      ['第一批', '第二批'],
    );
    assert.notEqual(rows[0].id, job);
    assert.deepEqual(JSON.parse(rows[0].recipe), { characterSheet: visualCharacter('任青', 'anime') });
    assert.deepEqual(
      JSON.parse(rows[0].images).map(({ imagePath }) => imagePath),
      paths,
    );
    assert.ok(rows.every((row) => row.book === book.id && !row.connection && !row.prompt_id && row.images));
    assert.equal((await target.backup.restore(archive)).alreadyImported, true);
    assert.equal(target.db.all('SELECT * FROM novel_comfy_jobs').length, 2);
  } finally {
    await source.context.fiber.dispose();
    await target.context.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});

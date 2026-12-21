import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { backupSpace, restoreSpace } from './space-backup.mjs';
import { claimDataDirectory } from './data-directory.mjs';

test('encrypted space recovery includes WAL state, original PIN and credentials, with exclusive publication', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'novel-space-fixture-'));
  const source = join(temp, 'data'),
    home = join(source, 'home');
  const archive = join(temp, 'book-space.nhspace'),
    restored = join(temp, 'new'),
    locked = join(temp, 'locked');
  const secret = 'fixture-not-a-real-key',
    password = 'fixture-long-passphrase';
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(
    join(source, '.novelharness-store.json'),
    JSON.stringify({ format: 'novelharness-store-v1', mode: 'shared' }),
  );
  await writeFile(join(source, 'owner-key.txt'), 'fictional-owner-key-'.repeat(4));
  await writeFile(join(home, '.credentials.yaml'), secret);
  await writeFile(join(home, 'sessions/fixture.log'), 'mock conversation only');
  const main = new Database(join(source, 'main.sqlite'));
  main.pragma('journal_mode = WAL');
  main.pragma('wal_autocheckpoint = 0');
  main.exec("CREATE TABLE vfs_meta(k TEXT,v INTEGER); INSERT INTO vfs_meta VALUES('schema_version',8);");
  main.exec("CREATE TABLE works(title TEXT); INSERT INTO works VALUES('备份后可继续写');");
  const pin = new Database(join(home, 'web-pin.sqlite'));
  pin.exec('CREATE TABLE pin_kv(key TEXT,value TEXT)');
  pin
    .prepare('INSERT INTO pin_kv VALUES (?,?)')
    .run('pin-state', JSON.stringify({ pin: { value: 'fixture-hash' } }));
  pin.close();
  try {
    const lock = await claimDataDirectory(source, 'shared');
    try {
      await assert.rejects(backupSpace(source, locked, password), /正在使用/);
    } finally {
      await lock.release();
    }
    await backupSpace(source, archive, password);
    assert.equal((await readFile(archive)).includes(Buffer.from(secret)), false);
    await assert.rejects(backupSpace(source, archive, password), { code: 'EEXIST' });
    await assert.rejects(restoreSpace(archive, restored, 'incorrect-passphrase'));
    await assert.rejects(stat(restored), { code: 'ENOENT' });
    await restoreSpace(archive, restored, password);
    assert.equal(await readFile(join(restored, 'home/.credentials.yaml'), 'utf8'), secret);
    assert.equal(
      await readFile(join(restored, 'home/sessions/fixture.log'), 'utf8'),
      'mock conversation only',
    );
    const copy = new Database(join(restored, 'main.sqlite'));
    try {
      assert.equal(copy.prepare('SELECT title FROM works').get().title, '备份后可继续写');
    } finally {
      copy.close();
    }
    const copiedPin = new Database(join(restored, 'home/web-pin.sqlite'));
    try {
      assert.equal(
        JSON.parse(copiedPin.prepare('SELECT value FROM pin_kv').get().value).pin.value,
        'fixture-hash',
      );
    } finally {
      copiedPin.close();
    }
    await assert.rejects(restoreSpace(archive, restored, password), { code: 'EEXIST' });
    const corrupted = await open(archive, 'r+');
    try {
      await corrupted.write(Buffer.from('Z'), 0, 1, (await corrupted.stat()).size - 4);
    } finally {
      await corrupted.close();
    }
    await assert.rejects(restoreSpace(archive, locked, password));
    await assert.rejects(stat(locked), { code: 'ENOENT' });
  } finally {
    main.close();
    await rm(temp, { recursive: true, force: true });
  }
});

for (const desktop of [false, true]) test('stopped private backup and restore, desktop layout: ' + desktop, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'novel-formal-fixture-'));
  const source = join(temp, desktop ? 'data' : 'data/official-validation/integration/formal-promotion');
  const runtime = desktop ? join(temp, 'runtime') : temp;
  if (desktop) await mkdir(runtime);
  const home = join(source, 'home'),
    output = join(temp, 'formal.nhspace');
  const restore = join(temp, 'shared-copy'),
    marker = '.novelharness-store.json';
  const policy = 'preserve-current-formal-only',
    revision = 'synthetic-formal-source',
    password = 'fixture-formal-password';
  await mkdir(home, { recursive: true });
  const write = (path, value) => writeFile(path, JSON.stringify(value));
  const running = (pid) =>
    write(join(runtime, 'production-running.json'), {
      pid,
      dataPolicy: policy,
      sourceRevision: revision,
      port: 3211,
    });
  await write(join(runtime, 'production-runtime.json'), {
    ...(desktop ? { layout: 'desktop-v1' } : {}),
    format: 'novel-private-production-runtime-v1',
    dataPolicy: policy,
    sourceRevision: revision,
  });
  await write(join(source, 'promotion.json'), {
    format: 'novel-formal-only-promotion-v1',
    dataPolicy: policy,
    status: 'offline-conversion-verified',
    codeRevision: revision,
  });
  await writeFile(join(source, 'owner-key.txt'), 'synthetic-official-owner-'.repeat(4));
  await writeFile(join(home, '.credentials.yaml'), 'synthetic-official-model-credential');
  const data = new Database(join(source, 'main.sqlite'));
  data.pragma('journal_mode = WAL');
  data.exec("CREATE TABLE vfs_meta(k TEXT,v INTEGER); INSERT INTO vfs_meta VALUES('schema_version',8);");
  data.close();
  const pin = new Database(join(home, 'web-pin.sqlite'));
  pin.exec('CREATE TABLE pin_kv(key TEXT,value TEXT)');
  pin.prepare('INSERT INTO pin_kv VALUES (?,?)').run(
    'pin-state',
    JSON.stringify({
      version: 1,
      pin: { value: 'fixture-official-hash' },
      epoch: 'fixture-official-epoch',
    }),
  );
  pin.close();
  try {
    await running(process.pid);
    await assert.rejects(backupSpace(source, output, password), /旧正式站仍在运行/);
    await running(2147483647);
    const visitors = join(source, 'visitor-secret.json');
    await writeFile(visitors, 'unauthorized-space-fixture');
    await assert.rejects(backupSpace(source, output, password), /包含访客空间/);
    await rm(visitors);
    await backupSpace(source, output, password);
    await assert.rejects(stat(join(source, marker)), { code: 'ENOENT' });
    await assert.rejects(stat(join(source, '.adoption.lock')), { code: 'ENOENT' });
    await restoreSpace(output, restore, password);
    assert.deepEqual(JSON.parse(await readFile(join(restore, marker), 'utf8')), {
      format: 'novelharness-store-v1',
      mode: 'shared',
      authAuthority: 'localhost:3211',
      legacyCookies: ['dsh_edge_owner', 'novel_pin'],
    });
    assert.equal(
      await readFile(join(restore, 'home/.credentials.yaml'), 'utf8'),
      'synthetic-official-model-credential',
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

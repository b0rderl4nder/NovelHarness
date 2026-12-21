import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { emitKeypressEvents } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { privateDirectory } from '../scripts/private-directory.mjs';
import { loadDeploymentConfig, storageDirectory } from './config.mjs';
import { claimDataDirectory } from './data-directory.mjs';
import { pinIsConfigured } from './initial-pin.mjs';

const magic = Buffer.from('NHSPACE1');
const headerBytes = magic.length + 16 + 12;
const tagBytes = 16;
const marker = '.novelharness-store.json';
const required = [marker, 'main.sqlite', 'owner-key.txt', 'home/web-pin.sqlite'];
const rootEntries = new Set([...required.slice(0, 3), 'home']);
const metadataLimit = 16384;
const keyFor = (passphrase, salt) => {
  if (typeof passphrase !== 'string' || passphrase.length < 12) throw new Error('备份口令至少 12 个字符。');
  return scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
};

function safeArchivePath(path) {
  if (typeof path !== 'string' || !path || path.length > 4096) return false;
  const parts = path.split('/');
  return (
    rootEntries.has(parts[0]) &&
    (parts.length === 1 || parts[0] === 'home') &&
    parts.every(
      (name) =>
        name &&
        name !== '.' &&
        name !== '..' &&
        name !== 'node_modules' &&
        !/[\\:<>\u0000-\u001f"|?*]|[ .]$/.test(name) &&
        !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name),
    )
  );
}

function openDatabase(path) {
  return new Database(path, { readonly: true, fileMustExist: true });
}

async function validateStore(root, legacy = false) {
  const home = await lstat(resolve(root, 'home'));
  if (!home.isDirectory() || home.isSymbolicLink()) throw new Error('数据目录不完整，未处理。');
  for (const file of legacy ? required.slice(1) : required) {
    const stat = await lstat(resolve(root, file));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('数据目录不完整，未处理。');
  }
  if (!legacy) {
    const { format, mode } = JSON.parse(await readFile(resolve(root, marker), 'utf8'));
    if (format !== 'novelharness-store-v1' || mode !== 'shared')
      throw new Error('整空间备份适用于私人共享模式。');
  }
  for (const name of ['main.sqlite', 'home/web-pin.sqlite']) {
    const db = openDatabase(resolve(root, name));
    try {
      if (
        db.pragma('quick_check', { simple: true }) !== 'ok' ||
        (name === 'main.sqlite' &&
          db.prepare("SELECT v FROM vfs_meta WHERE k='schema_version'").get()?.v !== 8)
      )
        throw new Error('SQLite 数据库或格式检查失败。');
      if (legacy && name === 'home/web-pin.sqlite') {
        const row = db.prepare('SELECT value FROM pin_kv WHERE key=?').get('pin-state');
        const state = JSON.parse(row?.value ?? 'null');
        if (state?.version !== 1 || !state.pin || !state.epoch)
          throw new Error('旧正式站 PIN 数据无法核验。');
      }
    } finally {
      db.close();
    }
  }
  if ((await readFile(resolve(root, 'owner-key.txt'), 'utf8')).trim().length < 32 || !pinIsConfigured(root))
    throw new Error('现有恢复凭据或 PIN 数据异常，未创建空间备份。');
}

function assertStopped(running) {
  if (!Number.isSafeInteger(running?.pid) || running.pid < 1)
    throw new Error('旧正式站没有可核验的进程记录。');
  try {
    process.kill(running.pid, 0);
    throw new Error('旧正式站仍在运行，请先确认空闲并停稳。');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function formalBackupSource(root) {
  const suffix = 'data/official-validation/integration/formal-promotion';
  const desktop = basename(root) === 'data';
  const runtime = desktop ? resolve(root, '../runtime') : resolve(root, '../../../..');
  if (
    desktop ? (await realpath(runtime)) !== runtime : relative(runtime, root).replaceAll('\\', '/') !== suffix
  )
    throw new Error('请选择已登记的私人数据目录，或旧正式站的 formal-promotion 目录。');
  const names = await readdir(root);
  if (
    names.some(
      (name) => name === 'visitor-secret.json' || name === 'visitors' || /^[a-f0-9]{64}$/i.test(name),
    )
  )
    throw new Error('旧正式站目录包含访客空间，未做跨访客归档。');
  const paths = [
    resolve(runtime, 'production-runtime.json'),
    resolve(root, 'promotion.json'),
    resolve(runtime, 'production-running.json'),
  ];
  const metadata = async () =>
    Promise.all(
      paths.map(async (path) => {
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024)
          throw new Error('旧正式站身份记录无效。');
        return readFile(path, 'utf8');
      }),
    );
  const receipts = await metadata();
  const [manifest, promotion, running] = receipts.map((value) => JSON.parse(value));
  const policy = 'preserve-current-formal-only';
  if (
    manifest.format !== 'novel-private-production-runtime-v1' ||
    (desktop ? manifest.layout !== 'desktop-v1' : manifest.layout !== undefined) ||
    manifest.dataPolicy !== policy ||
    promotion.format !== 'novel-formal-only-promotion-v1' ||
    promotion.dataPolicy !== policy ||
    promotion.status !== 'offline-conversion-verified' ||
    running.dataPolicy !== policy ||
    typeof manifest.sourceRevision !== 'string' ||
    !manifest.sourceRevision ||
    manifest.sourceRevision !== promotion.codeRevision ||
    manifest.sourceRevision !== running.sourceRevision ||
    ![3211, 3213].includes(running.port)
  )
    throw new Error('旧正式站身份记录不一致，未归档。');
  assertStopped(running);
  const lockPath = resolve(root, '.adoption.lock');
  const handle = await open(lockPath, 'wx', 0o600);
  try {
    await handle.writeFile(String(process.pid));
  } catch (error) {
    await handle.close();
    await unlink(lockPath);
    throw error;
  }
  return {
    legacyMarker: Buffer.from(
      JSON.stringify({
        format: 'novelharness-store-v1',
        mode: 'shared',
        authAuthority: 'localhost:' + running.port,
        legacyCookies: ['dsh_edge_owner', 'novel_pin'],
      }),
    ),
    async verify() {
      assertStopped(running);
      if ((await metadata()).some((value, index) => value !== receipts[index]))
        throw new Error('旧正式站运行记录在归档期间已改变，未发布备份。');
    },
    async release() {
      await handle.close();
      await unlink(lockPath);
    },
  };
}

async function backupSource(root) {
  let stat;
  try {
    stat = await lstat(resolve(root, marker));
  } catch (error) {
    if (error.code === 'ENOENT') return formalBackupSource(root);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('数据目录登记文件异常。');
  return claimDataDirectory(root, 'shared');
}

async function* tree(root, path) {
  const filename = resolve(root, path),
    stat = await lstat(filename);
  if (!safeArchivePath(path) || stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()))
    throw new Error('空间含不支持的路径或链接，未继续归档。');
  if (stat.isFile()) {
    yield { path, filename, size: stat.size };
    return;
  }
  yield { path, size: null };
  for (const name of (await readdir(filename)).sort()) {
    if (name === 'node_modules' || /\.sqlite-(?:wal|shm|journal)$/.test(name)) continue;
    if (/^\.portable-restore-/.test(name) && path === 'home') continue;
    yield* tree(root, path + '/' + name);
  }
}

async function legacyFingerprint(root) {
  const hash = createHash('sha256');
  for (const name of rootEntries) {
    if (name === marker) continue;
    for await (const item of tree(root, name)) {
      const stat = await lstat(resolve(root, item.path), { bigint: true });
      hash.update(
        JSON.stringify([
          item.path,
          item.size,
          String(stat.ino),
          ...(item.filename ? [String(stat.mtimeNs), String(stat.ctimeNs)] : []),
        ]),
      );
      if (!item.filename?.endsWith('.sqlite')) continue;
      for (const suffix of ['-wal', '-journal']) {
        try {
          const sidecar = await lstat(item.filename + suffix, { bigint: true });
          if (!sidecar.isFile() || sidecar.isSymbolicLink()) throw new Error('SQLite 日志链接无效。');
          hash.update(
            JSON.stringify([suffix, String(sidecar.size), String(sidecar.mtimeNs), String(sidecar.ctimeNs)]),
          );
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }
  }
  return hash.digest('hex');
}

async function* seal(root, scratch, passphrase, legacyMarker) {
  const header = Buffer.concat([magic, randomBytes(headerBytes - magic.length)]);
  const cipher = createCipheriv(
    'aes-256-gcm',
    keyFor(passphrase, header.subarray(8, 24)),
    header.subarray(24),
  );
  cipher.setAAD(header);
  yield header;
  for (const path of rootEntries) {
    if (path === marker && legacyMarker) {
      yield cipher.update(Buffer.from(JSON.stringify({ path, size: legacyMarker.length }) + '\n'));
      yield cipher.update(legacyMarker);
      continue;
    }
    for await (const item of tree(root, path)) {
      let { filename, size } = item;
      if (filename?.endsWith('.sqlite')) {
        const db = openDatabase(filename),
          copy = resolve(scratch, 'sqlite-copy');
        try {
          await db.backup(copy);
        } finally {
          db.close();
        }
        filename = copy;
        size = (await lstat(copy)).size;
      }
      yield cipher.update(Buffer.from(JSON.stringify({ path: item.path, size }) + '\n'));
      if (filename) {
        let read = 0;
        for await (const chunk of createReadStream(filename)) {
          read += chunk.length;
          yield cipher.update(chunk);
        }
        if (read !== size) throw new Error('来源数据在归档时变化。');
        if (filename === resolve(scratch, 'sqlite-copy')) await unlink(filename);
      }
    }
  }
  yield cipher.update(Buffer.from('{"end":true}\n'));
  yield cipher.final();
  yield cipher.getAuthTag();
}

async function targetPath(path) {
  return resolve(await realpath(dirname(resolve(path))), basename(path));
}

export async function backupSpace(dataRoot, output, passphrase) {
  const root = await realpath(dataRoot),
    target = await targetPath(output);
  const rel = relative(root, target);
  if (!rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)))
    throw new Error('备份文件请选择数据目录外的位置。');
  const source = await backupSource(root);
  let scratch, temporary;
  try {
    await validateStore(root, !!source.legacyMarker);
    const before = source.legacyMarker ? await legacyFingerprint(root) : null;
    scratch = await mkdtemp(resolve(root, '.space-export-'));
    await privateDirectory(scratch);
    temporary = resolve(dirname(target), '.novelharness-' + randomBytes(16).toString('hex') + '.partial');
    await pipeline(
      Readable.from(seal(root, scratch, passphrase, source.legacyMarker)),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
    );
    const archive = await open(temporary, 'r+');
    try {
      await archive.sync();
    } finally {
      await archive.close();
    }
    if (before && before !== (await legacyFingerprint(root)))
      throw new Error('旧正式站数据在归档期间已改变，未发布备份。');
    await source.verify?.();
    await link(temporary, target); // Exclusive name publication on the same filesystem.
  } finally {
    try {
      if (temporary) await rm(temporary, { force: true });
      if (scratch) await rm(scratch, { recursive: true, force: true });
    } finally {
      await source.release();
    }
  }
}

async function* unseal(archive, passphrase) {
  const file = await open(archive, 'r');
  try {
    const { size } = await file.stat(),
      header = Buffer.alloc(headerBytes),
      tag = Buffer.alloc(tagBytes);
    if (
      size <= headerBytes + tagBytes ||
      (await file.read(header, 0, headerBytes, 0)).bytesRead !== headerBytes ||
      !header.subarray(0, magic.length).equals(magic) ||
      (await file.read(tag, 0, tagBytes, size - tagBytes)).bytesRead !== tagBytes
    )
      throw new Error('无法识别完整的 NovelHarness 空间备份。');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      keyFor(passphrase, header.subarray(8, 24)),
      header.subarray(24),
    );
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    for await (const chunk of file.createReadStream({
      start: headerBytes,
      end: size - tagBytes - 1,
      autoClose: false,
    }))
      yield decipher.update(chunk);
    yield decipher.final();
  } finally {
    await file.close();
  }
}

async function extract(archive, root, passphrase) {
  const reader = unseal(archive, passphrase);
  let buffered = Buffer.alloc(0);
  const fill = async () => {
    const next = await reader.next();
    if (next.done) return false;
    buffered = Buffer.concat([buffered, next.value]);
    return true;
  };
  const seen = new Set();
  try {
    while (true) {
      let split;
      while ((split = buffered.indexOf(10)) < 0) {
        if (buffered.length > metadataLimit || !(await fill())) throw new Error('备份头无效或备份截断。');
      }
      if (split > metadataLimit) throw new Error('备份头超出上限。');
      const record = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(buffered.subarray(0, split)),
      );
      buffered = buffered.subarray(split + 1);
      if (record.end === true) break;
      const { path, size } = record;
      if (!safeArchivePath(path) || seen.has(path.toLowerCase())) throw new Error('备份路径无效或重复。');
      if (seen.size >= 500000) throw new Error('备份文件数量超过上限。');
      seen.add(path.toLowerCase());
      const destination = resolve(root, path);
      if (size === null) await mkdir(destination, { mode: 0o700 });
      else {
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('备份文件大小无效。');
        const output = await open(destination, 'wx', 0o600);
        try {
          for (let remaining = size; remaining > 0;) {
            if (!buffered.length && !(await fill())) throw new Error('备份文件截断。');
            const count = Math.min(remaining, buffered.length);
            if (!count) continue;
            await output.writeFile(buffered.subarray(0, count));
            buffered = buffered.subarray(count);
            remaining -= count;
          }
          await output.sync();
        } finally {
          await output.close();
        }
      }
    }
    do {
      if (buffered.length) throw new Error('备份尾部含未知数据。');
    } while (await fill()); // Reaching EOF validates the GCM authentication tag.
  } finally {
    await reader.return().catch(() => {});
  }
}

export async function restoreSpace(archive, destination, passphrase) {
  const target = await targetPath(destination);
  const scratch = await mkdtemp(resolve(dirname(target), '.novelharness-restore-'));
  let reserved = false,
    published = false;
  try {
    await privateDirectory(scratch);
    await extract(archive, scratch, passphrase);
    await validateStore(scratch);
    await mkdir(target, { mode: 0o700 }); // EEXIST means no write to the requested destination.
    reserved = true;
    await privateDirectory(target);
    const lock = resolve(target, '.adoption.lock');
    await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    for (const name of rootEntries) await rename(resolve(scratch, name), resolve(target, name));
    await unlink(lock);
    published = true;
  } finally {
    if (reserved && !published) await rm(target, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

function hiddenPassphrase(label) {
  const input = process.stdin;
  if (!input.isTTY) throw new Error('请在交互式终端运行，备份口令不会显示。');
  emitKeypressEvents(input);
  const raw = input.isRaw,
    paused = input.isPaused();
  input.setRawMode(true);
  input.resume();
  process.stderr.write(label);
  return new Promise((resolve, reject) => {
    let value = '';
    function receive(text, key) {
      if (key?.name === 'return' || (key?.ctrl && key.name === 'c')) {
        input.off('keypress', receive);
        input.setRawMode(raw);
        if (paused) input.pause();
        process.stderr.write('\n');
        if (key.ctrl) reject(new Error('已取消。'));
        else resolve(value);
      } else if (key?.name === 'backspace') value = [...value].slice(0, -1).join('');
      else if (
        !key?.ctrl &&
        !key?.meta &&
        text &&
        !/[\u0000-\u001f\u007f]/.test(text) &&
        value.length + text.length <= 512
      )
        value += text;
    }
    input.on('keypress', receive);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { positionals, values } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: { 'data-dir': { type: 'string' } },
    });
    const [command, first, second, extra] = positionals;
    const explicitRoot = values['data-dir'];
    if (
      extra ||
      !first ||
      (command === 'backup' ? !!second : command !== 'restore' || !second || explicitRoot !== undefined)
    )
      throw new Error(
        '用法：node cloud/selfhost/space-backup.mjs backup 文件.nhspace [--data-dir 原目录] | restore 文件.nhspace 新目录',
      );
    const passphrase = await hiddenPassphrase('空间备份口令（输入不显示） ');
    if (command === 'backup') {
      const config = explicitRoot ? null : await loadDeploymentConfig();
      if (config && config.mode !== 'shared') throw new Error('当前配置不是私人共享模式。');
      if (passphrase !== (await hiddenPassphrase('再次输入备份口令 '))) throw new Error('两次输入不一致。');
      await backupSpace(explicitRoot || storageDirectory(config), first, passphrase);
      process.stdout.write('空间备份已加密并保存。\n');
    } else {
      await restoreSpace(first, second, passphrase);
      process.stdout.write('已核验并恢复到新目录。可以用部署检查核对该目录，再按需启动。\n');
    }
  } catch (error) {
    // Never print raw parsing or filesystem error details from potentially sensitive content.
    const message = /^\p{Script=Han}/u.test(error.message) && !error.code ? error.message : '';
    process.stderr.write(
      (message || '操作未完成。请核对备份口令、文件完整性及目录权限，并确认目标文件或目录尚不存在。') + '\n',
    );
    process.exitCode = 1;
  }
}

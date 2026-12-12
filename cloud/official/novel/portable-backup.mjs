import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, mkdir } from 'node:fs/promises';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import { commitPreparedImageFile } from '@deepseek-ai/dsh-attachment-local';
import { bookIsGenerating } from '../../worker/native-workspace.mjs';
import { captureVisuals, prepareVisuals } from './portable-backup-visuals.mjs';
import { restoreBookReferences } from './portable-backup-references.mjs';
import {
  PORTABLE_BOOK_FORMAT,
  PORTABLE_BOOK_LIMIT,
  validRelativePath,
} from '../../worker/shared/portable-book.mjs';

const books = '/workspace/novels';
const idPattern = /^b-[a-f0-9]{32}$/;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const invalid = () => fail(400, '备份内容或校验值有误，未恢复。');
const within = (path, root) =>
  typeof path === 'string' &&
  (path === root || (path.startsWith(root + '/') && validRelativePath(path.slice(root.length + 1))));
const fileLimit = 8192;
const sessionLimit = 512;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

function entry(path, content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return { path, sha256: sha(buffer), data: buffer.toString('base64') };
}

function decode(file) {
  if (!file || typeof file.data !== 'string' || typeof file.sha256 !== 'string') invalid();
  const buffer = Buffer.from(file.data, 'base64');
  if (buffer.toString('base64') !== file.data || sha(buffer) !== file.sha256) invalid();
  return buffer;
}

function directory(fs, path) {
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(409, '书库目录存在链接或异常，未操作。');
}

function captureFiles(fs, db, root, remaining) {
  return db.transactionSync(() => {
    for (const ancestor of ['/workspace', books, root]) directory(fs, ancestor);
    let count = 0,
      size = 0;
    const files = [],
      directories = [];
    function walk(folder, prefix = '') {
      for (const name of fs.readdirSync(folder).sort()) {
        const relative = prefix ? prefix + '/' + name : name;
        if (++count > fileLimit) fail(413, '本书文件过多，请使用主机空间备份。');
        if (name.includes('/') || !validRelativePath(relative)) fail(409, '本书含无效路径，未导出。');
        const path = root + '/' + relative,
          stat = fs.lstatSync(path);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          size += bytes(relative) + 1;
          if (size > remaining) fail(413, '本书超过便携备份上限，请使用主机空间备份。');
          directories.push(relative);
          walk(path, relative);
        } else if (stat.isFile() && stat.nlink <= 1) {
          size += Math.ceil(stat.size / 3) * 4 + Buffer.byteLength(relative) + 110;
          if (size > remaining) fail(413, '本书超过便携备份上限，请使用主机空间备份。');
          files.push(entry(relative, fs.readFileSync(path)));
        } else fail(409, '本书含链接或特殊文件，未读取书外内容。');
      }
    }
    walk(root);
    const visuals = captureVisuals(db, root.slice(books.length + 1));
    if (size + bytes(visuals) > remaining) fail(413, '本书超过便携备份上限，请使用主机空间备份。');
    return { files, directories, visuals };
  });
}

function receipt(content, id) {
  let book;
  try {
    book = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
  } catch {
    invalid();
  }
  if (
    book?.format !== 'novel-harness-book-v1' ||
    book.id !== id ||
    book.root !== books + '/' + id ||
    !Array.isArray(book.files)
  )
    invalid();
  return book;
}

function bookSessions(persistence, root, signal) {
  return persistence
    .list({ signal })
    .then((entries) =>
      entries
        .filter(({ header }) => within(header.cwd, root))
        .sort((a, b) => a.header.id.localeCompare(b.header.id)),
    );
}

function attachmentRefs(value, refs) {
  if (!value || typeof value !== 'object') return;
  const ref = value.attachment;
  if ((value.type === 'image' || value.type === 'file') && ref?.attachmentId) {
    if (
      !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 0 ||
      (value.type === 'file' && (typeof ref.name !== 'string' || !ref.name))
    )
      invalid();
    const key = value.type + ':' + ref.attachmentId + (value.type === 'file' ? ':' + ref.name : '');
    const prior = refs.get(key);
    if (prior && prior.ref.bytes !== ref.bytes) invalid();
    refs.set(key, { type: value.type, ref });
  }
  for (const child of Object.values(value)) attachmentRefs(child, refs);
}

export function portableBookBackup({ fs, db, host, persistence, attachments, home, readIdentity }) {
  const idle = (root) => {
    if (bookIsGenerating(host, root)) fail(409, '本书正在生成，请在本轮完成后备份。');
  };
  const restoring = new Set();

  async function capture(id, signal) {
    const root = books + '/' + id;
    idle(root);
    const title = readIdentity(id).title;
    const snapshots = await bookSessions(persistence, root, signal);
    if (
      snapshots.length > sessionLimit ||
      snapshots.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0) > PORTABLE_BOOK_LIMIT
    )
      fail(413, '本书对话超过便携备份上限，请使用主机空间备份。');
    const sessions = [],
      images = [],
      refs = new Map();
    let size = 0;
    const add = (list, item) => {
      size += bytes(item);
      if (size > PORTABLE_BOOK_LIMIT) fail(413, '本书超过便携备份上限，请使用主机空间备份。');
      list.push(item);
    };
    for (const snapshot of snapshots) {
      const handle = await persistence.open(snapshot.header.id, 'read', { signal });
      try {
        const { events } = await handle.read(0, undefined, { signal });
        attachmentRefs(events, refs);
        add(sessions, { header: handle.header, inheritedEventCount: handle.inheritedEventCount, events });
      } finally {
        await handle.close();
      }
    }
    for (const [key, { ref, type }] of refs) {
      if (size + Math.ceil(ref.bytes / 3) * 4 > PORTABLE_BOOK_LIMIT)
        fail(413, '本书附件超过便携备份上限，请使用主机空间备份。');
      let data;
      if (type === 'image') ({ data } = await attachments.readImage(ref, signal));
      else {
        const chunks = [];
        let length = 0;
        for await (const chunk of attachments.readFileStream(ref, signal)) {
          if ((length += chunk.length) > ref.bytes) fail(409, '本书对话附件长度已变化。');
          chunks.push(chunk);
        }
        data = Buffer.concat(chunks, length);
      }
      if (data.length !== ref.bytes || 'sha256:' + sha(data) !== ref.attachmentId)
        fail(409, '本书对话附件校验不符，未导出不完整备份。');
      add(images, entry(key, data));
    }
    const final = await bookSessions(persistence, root, signal);
    if (
      snapshots.length !== final.length ||
      snapshots.some(
        (item, index) => item.header.id !== final[index].header.id || item.revision !== final[index].revision,
      )
    )
      fail(409, '备份期间本书对话有更新，请重试。');
    idle(root);
    signal?.throwIfAborted();
    if (readIdentity(id).title !== title) fail(409, '备份期间书名有更新，请重试。');
    const tree = captureFiles(fs, db, root, PORTABLE_BOOK_LIMIT - size);
    const payload = {
      format: PORTABLE_BOOK_FORMAT,
      sourceId: id,
      title,
      createdAt: new Date().toISOString(),
      ...tree,
      sessions,
      images,
    };
    const encoded = JSON.stringify(payload);
    if (Buffer.byteLength(encoded) + 90 > PORTABLE_BOOK_LIMIT)
      fail(413, '本书超过便携备份上限，请使用主机空间备份。');
    // Insert integrity in the existing JSON text without encoding the whole book twice.
    return encoded.slice(0, -1) + ',"integrity":"' + sha(encoded) + '"}';
  }

  async function restore(input, signal) {
    if (!input || typeof input !== 'object') invalid();
    const { integrity, ...payload } = input;
    const { files, directories, sessions, images, sourceId } = payload;
    if (
      payload.format !== PORTABLE_BOOK_FORMAT ||
      !idPattern.test(sourceId) ||
      typeof payload.title !== 'string' ||
      !Array.isArray(files) ||
      !Array.isArray(directories) ||
      files.length + directories.length > fileLimit ||
      !Array.isArray(sessions) ||
      sessions.length > sessionLimit ||
      !Array.isArray(images) ||
      typeof integrity !== 'string' ||
      sha(JSON.stringify(payload)) !== integrity
    )
      invalid();
    const fingerprint = sha('portable-book-copy-v2:' + integrity),
      id = 'b-' + fingerprint.slice(0, 32);
    if (id === sourceId) invalid();
    const root = books + '/' + id,
      sourceRoot = books + '/' + sourceId;
    const folders = new Set(directories),
      contents = new Map();
    if (folders.size !== directories.length) invalid();
    const safe = (path) => {
      if (!validRelativePath(path)) invalid();
      const slash = path.lastIndexOf('/');
      if (slash >= 0 && !folders.has(path.slice(0, slash))) invalid();
    };
    for (const folder of folders) safe(folder);
    for (const file of files) {
      safe(file?.path);
      if (contents.has(file.path) || folders.has(file.path)) invalid();
      contents.set(file.path, decode(file));
    }
    const original = receipt(contents.get('book.json'), sourceId);
    const book = {
      ...original,
      id,
      root,
      fingerprint,
      title: (payload.title.trim() || '未命名小说').slice(0, 190) + '（恢复副本）',
      restoredFrom: { id: sourceId, backedUpAt: payload.createdAt, integrity },
    };
    const sessionIds = new Map(),
      refs = new Map();
    const sessionId = (old) => {
      const hash = sha(id + ':' + old);
      return `session-${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    };
    for (const record of sessions) {
      const header = record?.header;
      if (
        header?.version !== 4 ||
        typeof header.id !== 'string' ||
        !header.id ||
        !within(header.cwd, sourceRoot) ||
        sessionIds.has(header.id) ||
        !Array.isArray(record.events)
      )
        invalid();
      sessionIds.set(header.id, sessionId(header.id));
      attachmentRefs(record.events, refs);
    }
    const imageBytes = new Map();
    for (const file of images) {
      const ref = refs.get(file?.path)?.ref;
      if (!ref || imageBytes.has(file.path) || file.sha256 !== ref.attachmentId.slice(7)) invalid();
      const data = decode(file);
      if (data.length !== ref.bytes) invalid();
      imageBytes.set(file.path, data);
    }
    if (imageBytes.size !== refs.size) invalid();

    for (const ancestor of ['/workspace', books]) directory(fs, ancestor);
    try {
      directory(fs, root);
      const existing = receipt(fs.readFileSync(root + '/book.json'), id);
      if (existing.restoredFrom?.integrity !== integrity) fail(409, '恢复位置已有其他数据，未覆盖。');
      return { book: existing, alreadyImported: true };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (restoring.has(id)) fail(409, '这份备份正在恢复，请稍后刷新书库。');
    const visuals = prepareVisuals(payload.visuals, contents);
    const remapEvents = restoreBookReferences({
      sourceId,
      id,
      sessions,
      sessionIds,
      contents,
      jobIds: visuals.jobIds,
    });
    restoring.add(id);
    let temp;
    const context = new Context();
    try {
      // Stage through the pinned validated DSH backend before publishing the book or its sessions.
      temp = await mkdtemp(join(home, '.portable-restore-'));
      await context.plugin(jsonl, { root: temp, compression: 'none', listConcurrency: 1 }).await();
      const staged = context.get('sessionPersistence');
      for (const { header, inheritedEventCount, events: originalEvents } of sessions) {
        signal?.throwIfAborted();
        const events = remapEvents(originalEvents);
        const target = {
          ...header,
          id: sessionIds.get(header.id),
          cwd: root + header.cwd.slice(sourceRoot.length),
          ...(header.parentSession ? { parentSession: sessionId(header.parentSession) } : {}),
        };
        if (await persistence.stat(target.id, { signal })) fail(409, '恢复对话标识已存在，未覆盖。');
        const handle = await staged.create(target, { inheritedEventCount, signal });
        try {
          await handle.append(events, { signal });
          await handle.flush({ signal });
        } finally {
          await handle.close();
        }
        const verify = await staged.open(target.id, 'read', { signal });
        try {
          if (
            sha(JSON.stringify((await verify.read(0, undefined, { signal })).events)) !==
              sha(JSON.stringify(events)) ||
            verify.inheritedEventCount !== inheritedEventCount
          )
            invalid();
        } finally {
          await verify.close();
        }
      }
      for (const [key, { type, ref }] of refs) {
        signal?.throwIfAborted();
        const data = imageBytes.get(key);
        if (type === 'image') await commitPreparedImageFile(attachments.root, { ref, data });
        else {
          const saved = await attachments.saveFile({ data, name: ref.name });
          if (saved.name !== ref.name || saved.bytes !== ref.bytes || saved.attachmentId !== ref.attachmentId)
            invalid();
        }
      }
      const projects = await readdir(temp, { withFileTypes: true });
      const sessionRoot = join(home, 'sessions');
      await mkdir(sessionRoot, { recursive: true, mode: 0o700 });
      const moved = [];
      signal?.throwIfAborted();
      try {
        db.transactionSync(() => {
          for (const ancestor of ['/workspace', books]) directory(fs, ancestor);
          visuals.insert(db, id);
          fs.mkdirSync(root);
          for (const folder of [...folders].sort()) fs.mkdirSync(root + '/' + folder);
          for (const [path, content] of contents) {
            if (path !== 'book.json') fs.writeFileSync(root + '/' + path, content, { flag: 'wx' });
          }
          for (const project of projects) {
            if (!project.isDirectory() || !project.name.startsWith('--workspace-novels-' + id)) invalid();
            const from = join(temp, project.name),
              to = join(sessionRoot, project.name);
            if (existsSync(to)) fail(409, '已存在恢复用的对话目录，未覆盖。');
            renameSync(from, to);
            moved.push({ from, to });
          }
          fs.writeFileSync(root + '/book.json', JSON.stringify(book), { flag: 'wx' });
        });
      } catch (error) {
        for (const { from, to } of moved.reverse()) renameSync(to, from);
        throw error;
      }
      return { book, alreadyImported: false };
    } finally {
      restoring.delete(id);
      await context.fiber.dispose();
      if (temp) await rm(temp, { recursive: true, force: true });
    }
  }
  return { capture, restore };
}

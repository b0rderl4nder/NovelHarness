// Only UNCOMMITTED local recovery data. Published books remain in original VFS.
const DATABASE = 'novel-unsubmitted-v1',
  STORE = 'drafts',
  owner = crypto.randomUUID();
let opening;
const queues = new Map();
const valid = (v) =>
  v && typeof v.text === 'string' && typeof v.baseText === 'string' && /^[a-f0-9]{64}$/.test(v.hash ?? '');
const changed = (v) => valid(v) && v.text !== v.baseText;
// The same key is shared by every tab. Keep independent edits in one atomic
// record and leave the newest draft on top for readers of the old format.
function copies(record) {
  if (!record) return [];
  const { alternatives = [], ...first } = record;
  if (!valid(first) || !Array.isArray(alternatives) || !alternatives.every(valid))
    throw new Error('本机草稿记录损坏，未覆盖；请保留本地备份。');
  return [first, ...alternatives];
}
function bundle([first, ...alternatives]) {
  return alternatives.length ? { ...first, alternatives } : (first ?? null);
}
function writeRecord(store, key, record) {
  if (record) store.put(record);
  else store.delete(key);
}
function sameCopy(a, b) {
  return (
    a &&
    b &&
    a.owner === b.owner &&
    a.hash === b.hash &&
    a.text === b.text &&
    a.baseText === b.baseText &&
    a.manualSave === b.manualSave
  );
}
export function updatedRecord(record, next, recovered) {
  const others = copies(record).filter(
    (row) => changed(row) && row.owner !== next.owner && !sameCopy(row, recovered),
  );
  return bundle([next, ...others]);
}
export function preferredDraft(record, writer, previous) {
  const rows = copies(record);
  return (
    rows.find((v) => v.owner === writer && changed(v)) ??
    rows.find((v) => previous && v.owner === previous && changed(v)) ??
    rows.find(changed) ??
    rows[0]
  );
}
// A reloaded page may continue the exact draft it read, but never another
// tab's subsequent keystrokes. A duplicated tab gets its own writer ID.
const recovered = new Map();
const hintKey = (key) => 'novel-draft-writer:' + key;
function previousWriter(key) {
  try {
    // A duplicated tab can inherit sessionStorage. Only a real reload is
    // eligible to resume the previous writer without explicit confirmation.
    if (globalThis.performance?.getEntriesByType?.('navigation')?.[0]?.type !== 'reload') return null;
    return sessionStorage.getItem(hintKey(key));
  } catch {
    return null;
  }
}
function rememberWriter(key) {
  try {
    sessionStorage.setItem(hintKey(key), owner);
  } catch {
    // The hint never contains text and is not required for recovery.
  }
}
function legacy(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    return valid(value) ? value : null;
  } catch {
    return null;
  }
}
function removeLegacy(key, value) {
  const old = legacy(key);
  if (old && old.hash === value.hash && old.text === value.text && old.baseText === value.baseText)
    try {
      localStorage.removeItem(key);
    } catch {
      /* old recovery copy stays */
    }
}
function open() {
  if (opening) return opening;
  const promise = new Promise((resolve, reject) => {
    let settled = false;
    const fail = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('本机草稿数据库不可用；请保存云端或下载本地稿。'));
      }
    };
    const timer = setTimeout(fail, 5000);
    let request;
    try {
      request = indexedDB.open(DATABASE, 1);
    } catch {
      fail();
      return;
    }
    request.onupgradeneeded = () => {
      if (settled) {
        request.transaction.abort();
        return;
      }
      request.result.createObjectStore(STORE, { keyPath: 'key' });
    };
    request.onerror = fail;
    request.onblocked = fail;
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      db.onversionchange = () => {
        db.close();
        if (opening === promise) opening = null;
      };
      resolve(db);
    };
  });
  opening = promise;
  promise.catch(() => {
    if (opening === promise) opening = null;
  });
  return promise;
}
function queued(key, action) {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
  const tail = next.catch(() => {});
  queues.set(key, tail);
  tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}
async function transaction(key, mutate) {
  const db = await open();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(STORE, mutate ? 'readwrite' : 'readonly', mutate ? { durability: 'strict' } : {});
    } catch {
      reject(new Error('无法创建本机草稿事务；请保存云端或下载本地稿。'));
      return;
    }
    let result;
    const timer = setTimeout(() => {
      try {
        tx.abort();
      } catch {}
    }, 5000);
    tx.oncomplete = () => {
      clearTimeout(timer);
      resolve(result);
    };
    tx.onabort = () => {
      clearTimeout(timer);
      reject(new Error('本机草稿保存失败，修改仍在编辑区；请保存或下载。'));
    };
    const store = tx.objectStore(STORE),
      request = store.get(key);
    request.onsuccess = () => {
      result = request.result;
      if (mutate) {
        try {
          result = mutate(store, result);
        } catch {
          tx.abort();
        }
      }
    };
  });
}
export function readDraft(key) {
  return queued(key, async () => {
    const old = legacy(key);
    let value;
    try {
      value = await transaction(key);
      if (value && !valid(value)) throw new Error('本机草稿记录损坏，未覆盖；请保留本地备份。');
      if (old && (!value || (changed(old) && !copies(value).some(changed)))) {
        value = { key, hash: old.hash, baseText: old.baseText, text: old.text, owner, manualSave: true };
        await transaction(key, (store, current) => {
          if (current && (!changed(old) || copies(current).some(changed))) {
            value = current;
            return current;
          }
          store.put(value);
          return value;
        });
        // Do not delete the prior copy merely because put() was requested.
        const verified = await transaction(key);
        if (
          !verified ||
          verified.hash !== value.hash ||
          verified.text !== value.text ||
          verified.baseText !== value.baseText
        )
          throw new Error('草稿迁移后校验不一致，旧缓存未清理。');
        removeLegacy(key, value);
      }
    } catch (e) {
      if (!old) throw e;
      return { ...old, manualSave: true, warning: '已从旧缓存恢复；新草稿缓存不可用，请及时保存或下载。' };
    }
    recovered.delete(key);
    if (!valid(value)) return null;
    const local = previousWriter(key);
    value = preferredDraft(value, owner, local);
    const foreign = value.owner !== owner;
    if (foreign && changed(value)) recovered.set(key, value);
    const alternative = legacy(key);
    return {
      ...value,
      otherPage: foreign && value.owner !== local,
      manualSave: value.manualSave === true || (foreign && value.owner !== local),
      ...(alternative && (alternative.hash !== value.hash || alternative.text !== value.text)
        ? { legacyAlternative: alternative }
        : {}),
    };
  });
}
export function writeDraft(key, value) {
  if (!valid(value)) return Promise.reject(new Error('本机草稿内容无效。'));
  return queued(key, async () => {
    const previous = recovered.get(key);
    const otherPage = previous && previous.owner !== previousWriter(key);
    const stored = await transaction(key, (store, current) => {
      if (
        otherPage &&
        previous.hash === value.hash &&
        previous.text === value.text &&
        previous.baseText === value.baseText &&
        copies(current).some((row) => sameCopy(row, previous))
      )
        return false;
      const next = {
        key,
        owner,
        hash: value.hash,
        baseText: value.baseText,
        text: value.text,
        manualSave: value.manualSave === true,
      };
      writeRecord(store, key, updatedRecord(current, next, otherPage ? null : previous));
      return true;
    });
    if (!stored) return;
    rememberWriter(key);
    recovered.delete(key);
    removeLegacy(key, value);
  });
}
export function settledRecord(current, { previousHash, hash, text }, writer) {
  if (!valid(current)) return current;
  if (current.alternatives)
    return bundle(
      copies(current)
        .map((row) => settledRecord(row, { previousHash, hash, text }, writer))
        .filter(Boolean),
    );
  if (current.text === text) return null;
  return current.owner === writer && current.hash === previousHash
    ? { ...current, hash, baseText: text }
    : current;
}
export function settleDraft(key, saved) {
  return queued(key, async () => {
    await transaction(key, (store, current) => {
      const next = settledRecord(current, saved, owner);
      if (next !== current) writeRecord(store, key, next);
    });
    recovered.delete(key);
    const old = legacy(key);
    if (old?.text === saved.text) removeLegacy(key, old);
  });
}
export function discardDraft(key, draft, { removeOther = false } = {}) {
  return queued(key, async () => {
    const previous = recovered.get(key);
    const other = previous && previous.owner !== previousWriter(key);
    if (other && !removeOther) return;
    await transaction(key, (store, current) => {
      const remaining = copies(current).filter(
        (row) =>
          !(
            (row.owner === owner || sameCopy(row, previous)) &&
            row.hash === draft.hash &&
            row.text === draft.text &&
            row.baseText === draft.baseText
          ),
      );
      writeRecord(store, key, bundle(remaining));
    });
    recovered.delete(key);
    removeLegacy(key, draft);
  });
}
async function pendingPaths(bookId, includeDocuments) {
  const start = 'novel-unsubmitted:' + bookId + ':',
    prefix = includeDocuments ? start : start + 'chapters/',
    paths = new Set();
  await Promise.all([...queues].filter(([key]) => key.startsWith(prefix)).map(([, tail]) => tail));
  const db = await open();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const timer = setTimeout(() => {
      try {
        tx.abort();
      } catch {}
    }, 5000);
    tx.oncomplete = () => {
      clearTimeout(timer);
      resolve();
    };
    tx.onabort = () => {
      clearTimeout(timer);
      reject(new Error('本机草稿检查失败，请重试。'));
    };
    const cursor = tx.objectStore(STORE).openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      try {
        if (copies(row.value).some(changed)) paths.add(row.key.slice(start.length));
        row.continue();
      } catch (error) {
        reject(error);
        tx.abort();
      }
    };
  });
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix) && changed(legacy(key))) paths.add(key.slice(start.length));
  }
  return [...paths];
}
export function pendingChapterPaths(bookId) {
  return pendingPaths(bookId, false);
}
export async function assertBookSaved(bookId, { includeDocuments = false } = {}) {
  const paths = await pendingPaths(bookId, includeDocuments);
  if (paths.length)
    throw new Error(
      '本书有 ' +
        paths.length +
        (includeDocuments ? ' 份文稿未保存' : ' 章未保存') +
        '，请先打开并核对本机草稿（' +
        paths
          .slice(0, 3)
          .map((path) => path.replace(/^chapters\//, ''))
          .join('、') +
        (paths.length > 3 ? '等' : '') +
        '），保存后重试。',
    );
}

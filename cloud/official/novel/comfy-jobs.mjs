import { request } from '../../shared/comfy-render.mjs';
import { createCharacterVisuals } from './character-visuals.mjs';

export function ensureComfyJobs(db) {
  db.run(`CREATE TABLE IF NOT EXISTS novel_comfy_jobs (
    id TEXT PRIMARY KEY, book TEXT NOT NULL, call_id TEXT NOT NULL,
    revision TEXT NOT NULL, caption TEXT NOT NULL, prompt_id TEXT, images TEXT, recipe TEXT, connection TEXT,
    abandoned INTEGER, UNIQUE (book, call_id)
  )`);
  const columns = db.all('PRAGMA table_info(novel_comfy_jobs)');
  for (const [name, type] of [
    ['recipe', 'TEXT'],
    ['connection', 'TEXT'],
    ['abandoned', 'INTEGER'],
  ])
    if (!columns.some((column) => column.name === name))
      db.run(`ALTER TABLE novel_comfy_jobs ADD COLUMN ${name} ${type}`);
}

// Only the opaque per-submission marker can prove ownership. Never match by
// queue position, filename, prompt text, seed or a character's display name.
export async function recoverPromptId(base, jobId, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(6000)]);
  const ids = new Set();
  for (const route of ['queue', 'history']) {
    try {
      const response = await request(base, route, {
        signal,
        binary: true,
        query: route === 'history' ? { max_items: '32' } : undefined,
      });
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > 8 * 1024 * 1024) throw new Error('ComfyUI 任务记录过大。');
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
      const entries =
        route === 'queue'
          ? [data.queue_running, data.queue_pending].flat()
          : Object.values(data).map((item) => item?.prompt);
      for (const item of entries) {
        if (
          Array.isArray(item) &&
          item[3]?.novel_job_id === jobId &&
          typeof item[1] === 'string' &&
          item[1].length > 0 &&
          item[1].length <= 256
        )
          ids.add(item[1]);
      }
      if (ids.size) break;
    } catch {
      // Some gateways expose only one endpoint or strip extra_data.
      if (signal.aborted) break;
    }
  }
  return ids.size === 1 ? [...ids][0] : null;
}

// Restoring a portable backup must not require a connection to the original
// image generator. Never expose pending jobs or enable generation on this path.
export function restoredGallery(db, book) {
  const hasRows = (table, condition = '') =>
    db.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table) &&
    db.one('SELECT 1 FROM ' + table + ' WHERE book=? ' + condition + ' LIMIT 1', book);
  if (
    !hasRows('novel_comfy_jobs', 'AND images IS NOT NULL') &&
    !hasRows('novel_character_visuals') &&
    !hasRows('novel_character_visual_variants')
  )
    return null;
  ensureComfyJobs(db);
  return createComfyGallery(db, createCharacterVisuals(db));
}

export function createComfyGallery(db, characterVisuals, submitting) {
  return {
    characterVisuals,
    gallery(book, cursor, sheetsOnly) {
      const limit = 8;
      const rows = db.all(
        `SELECT rowid AS position,id,caption,recipe,images FROM novel_comfy_jobs
        WHERE book=? AND images IS NOT NULL AND rowid < ?
        ${sheetsOnly ? "AND json_type(recipe, '$.characterSheet') = 'object'" : ''}
        ORDER BY rowid DESC LIMIT ?`,
        book,
        cursor,
        limit + 1,
      );
      return {
        unconfirmed: !submitting
          ? []
          : db
              .all(
                `SELECT id,caption,recipe FROM novel_comfy_jobs
          WHERE book=? AND prompt_id IS NULL AND images IS NULL AND abandoned IS NULL
          ${sheetsOnly ? "AND json_type(recipe, '$.characterSheet') = 'object'" : ''}
          ORDER BY rowid DESC`,
                book,
              )
              .filter(({ id }) => !submitting.has(id))
              .map(({ id, caption, recipe }) => ({
                id,
                caption,
                character: JSON.parse(recipe ?? '{}').characterSheet,
              })),
        batches: rows.slice(0, limit).map((row) => {
          const character = JSON.parse(row.recipe ?? '{}').characterSheet;
          return {
            id: row.id,
            caption: row.caption,
            images: JSON.parse(row.images),
            ...(character ? { character: characterVisuals.get(book, character) } : {}),
          };
        }),
        nextCursor: rows.length > limit ? rows[limit - 1].position : null,
      };
    },
    unbatched(book, images) {
      const batched = db.all(
        `SELECT DISTINCT json_extract(image.value, '$.imagePath') AS path
        FROM novel_comfy_jobs AS batch, json_each(batch.images) AS image
        WHERE batch.book=? AND batch.images IS NOT NULL AND json_extract(image.value, '$.imagePath')
          IN (SELECT value FROM json_each(?))`,
        book,
        JSON.stringify(images.map(({ imagePath }) => imagePath)),
      );
      const paths = new Set(batched.map(({ path }) => path));
      return images.filter(({ imagePath }) => !paths.has(imagePath));
    },
  };
}

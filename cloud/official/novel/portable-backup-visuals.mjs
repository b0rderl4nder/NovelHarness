import { createHash, randomUUID } from 'node:crypto';
import { illustrationPath, imageAsset } from '../../worker/shared/illustrations.mjs';
import {
  characterReferenceViews,
  createCharacterVisuals,
  referenceViewCrop,
  visualCharacter,
} from './character-visuals.mjs';
import { ensureComfyJobs } from './comfy-jobs.mjs';

// Only export the book's gallery and identity data. In particular, job
// connection, provider IDs, call IDs, settings and unfinished work stay local.
export function captureVisuals(db, book) {
  const rows = (table, fields, suffix = '') =>
    db.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
      ? db.all('SELECT ' + fields + ' FROM ' + table + ' WHERE book=? ' + suffix, book)
      : [];
  const fields = 'id,name,revision,chosen,candidates';
  const characters = [
    ...rows('novel_character_visuals', fields + ",'legacy' AS visualType"),
    ...rows('novel_character_visual_variants', fields + ',visual_type AS visualType'),
  ].map((row) => ({ ...row, candidates: JSON.parse(row.candidates) }));
  const views = rows(
    'novel_character_reference_views',
    'id,visual_type AS visualType,image_path AS imagePath,views',
  ).map((row) => ({ ...row, views: JSON.parse(row.views) }));
  const hasRecipe = db.all('PRAGMA table_info(novel_comfy_jobs)').some(({ name }) => name === 'recipe');
  const batches = rows(
    'novel_comfy_jobs',
    'id,caption,images,' + (hasRecipe ? 'recipe' : 'NULL AS recipe'),
    'AND images IS NOT NULL AND json_array_length(images) > 0 ORDER BY rowid',
  ).map(({ id, caption, images, recipe }) => {
    const sheet = JSON.parse(recipe ?? '{}')?.characterSheet;
    return {
      id,
      caption,
      images: JSON.parse(images).map(({ imagePath, label }) => ({ imagePath, label })),
      ...(sheet
        ? { characterSheet: { id: sheet.id, name: sheet.name, visualType: sheet.visualType ?? 'legacy' } }
        : {}),
    };
  });
  return { version: 1, characters, views, batches };
}

const fail = () => {
  throw Object.assign(new Error('备份中的定妆、裁切或插图批次无效，未恢复。'), { status: 400 });
};

export function prepareVisuals(visuals, contents) {
  const jobIds = new Map();
  if (visuals === undefined) return { jobIds, insert() {} }; // Earlier v2 archives only contain the assets.
  if (visuals?.version !== 1 || ![visuals.characters, visuals.views, visuals.batches].every(Array.isArray))
    fail();
  const dimensions = new Map();
  function image(path) {
    if (dimensions.has(path)) return dimensions.get(path);
    const bytes = contents.get(path);
    if (
      !bytes ||
      !illustrationPath(path) ||
      'illustrations/' + createHash('sha256').update(bytes).digest('hex') + '.json' !== path
    )
      fail();
    try {
      const { width, height } = imageAsset(bytes.toString('utf8'));
      dimensions.set(path, { width, height });
    } catch {
      fail();
    }
    return dimensions.get(path);
  }
  const characters = new Set();
  const views = new Set();
  const identity = (row) => {
    const character = visualCharacter(row?.name, row?.visualType);
    if (row.id !== character.id || row.name !== character.name || row.visualType !== character.visualType)
      fail();
    return character;
  };
  for (const row of visuals.characters) {
    const { id, visualType } = identity(row);
    const key = id + ':' + visualType;
    if (
      characters.has(key) ||
      !Number.isSafeInteger(row.revision) ||
      row.revision < 0 ||
      !Array.isArray(row.candidates) ||
      row.candidates.length > 12 ||
      new Set(row.candidates).size !== row.candidates.length ||
      (row.chosen !== null && !row.candidates.includes(row.chosen))
    )
      fail();
    row.candidates.forEach(image);
    characters.add(key);
  }
  for (const row of visuals.views) {
    if (
      typeof row?.id !== 'string' ||
      typeof row.visualType !== 'string' ||
      typeof row.imagePath !== 'string'
    )
      fail();
    const key = row?.id + ':' + row?.visualType;
    const path = key + ':' + row?.imagePath;
    // An older chosen image may have fallen out of the rolling candidate list.
    if (!characters.has(key) || views.has(path) || !Object.keys(row.views ?? {}).length) fail();
    for (const [name, box] of Object.entries(row.views)) {
      if (!characterReferenceViews.includes(name)) fail();
      referenceViewCrop(box, image(row.imagePath));
    }
    views.add(path);
  }
  const batches = visuals.batches.map((row) => {
    if (
      typeof row?.id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(row.id) ||
      jobIds.has(row.id) ||
      typeof row.caption !== 'string' ||
      !Array.isArray(row.images) ||
      !row.images.length ||
      row.images.length > 4
    )
      fail();
    const id = randomUUID();
    jobIds.set(row.id, id);
    const images = row.images.map((item) => {
      const size = image(item?.imagePath);
      return {
        imagePath: item.imagePath,
        label: typeof item.label === 'string' ? item.label : row.caption,
        ...size,
      };
    });
    const recipe = row.characterSheet ? { characterSheet: identity(row.characterSheet) } : {};
    return { id, caption: row.caption, images, recipe };
  });
  return {
    jobIds,
    // Run in the same transaction as the VFS publication. Never upsert into
    // an existing gallery and never create a job that can submit to ComfyUI.
    insert(db, book) {
      if (characters.size) createCharacterVisuals(db);
      for (const row of visuals.characters) {
        const values = [book, row.id, row.name, row.revision, row.chosen, JSON.stringify(row.candidates)];
        if (row.visualType === 'legacy')
          db.run(
            'INSERT INTO novel_character_visuals(book,id,name,revision,chosen,candidates) VALUES (?,?,?,?,?,?)',
            ...values,
          );
        else
          db.run(
            'INSERT INTO novel_character_visual_variants(book,id,name,revision,chosen,candidates,visual_type) VALUES (?,?,?,?,?,?,?)',
            ...values,
            row.visualType,
          );
      }
      for (const row of visuals.views)
        db.run(
          'INSERT INTO novel_character_reference_views(book,id,visual_type,image_path,views) VALUES (?,?,?,?,?)',
          book,
          row.id,
          row.visualType,
          row.imagePath,
          JSON.stringify(row.views),
        );
      if (batches.length) ensureComfyJobs(db);
      for (const row of batches)
        db.run(
          'INSERT INTO novel_comfy_jobs(id,book,call_id,revision,caption,images,recipe) VALUES (?,?,?,?,?,?,?)',
          row.id,
          book,
          'restored:' + row.id,
          'restored',
          row.caption,
          JSON.stringify(row.images),
          JSON.stringify(row.recipe),
        );
    },
  };
}

// Material metadata and exact source excerpts. No independently injected assistant workflow.
export const MATERIAL_ROLES = Object.freeze({
  'seed.md': 'author-intent',
  'setting.md': 'author-setting',
  'canon.json': 'confirmed-records-and-ai-suggestions',
  'rules.json': 'task-templates-and-project-parameters',
  'outline.json': 'planned-chapters',
  'notes/story-plan.md': 'story-direction',
  'memory.json': 'retrieval-notes',
});
export function materialSources(book, documents = []) {
  return documents.map((item) => ({
    path: book.root + '/' + item.path,
    ...(item.parts?.length ? { parts: item.parts.map((path) => book.root + '/' + path) } : {}),
    role: MATERIAL_ROLES[item.path] ?? 'book-document',
    ...(item.hash ? { hash: item.hash } : {}),
  }));
}
export function documentReadHint(book, document) {
  return document.parts?.length
    ? JSON.stringify({
        path: book.root + '/' + document.path,
        parts: document.parts.map((path) => book.root + '/' + path),
      })
    : book.root + '/' + document.path;
}
export function writingReferences(book, documents = []) {
  return JSON.stringify({ book: book.root, materials: materialSources(book, documents) });
}

export function writingTerms(parts) {
  const words = new Intl.Segmenter('zh', { granularity: 'word' });
  const terms = new Set();
  let previous = '';
  for (const { segment, isWordLike } of words.segment(parts.filter(Boolean).join('\n').slice(0, 4800))) {
    // Personal and place names often split into single Han characters.
    const single = isWordLike && /^\p{Script=Han}$/u.test(segment);
    if (previous && single) terms.add(previous + segment);
    previous = single ? segment : '';
    if (isWordLike && segment.length >= 2 && !/^\d+$/.test(segment)) terms.add(segment.toLowerCase());
    if (terms.size === 32) break;
  }
  return [...terms];
}

export function writingRelevance(text, terms) {
  const lower = text.toLowerCase();
  return terms.reduce((score, term) => score + (lower.includes(term) ? Math.min(term.length, 8) : 0), 0);
}

// The parsed canon supplies trust and identity. Match only direct array
// elements so slicing even a minified file never includes a neighbouring
// suggestion. String tokens consume escaped quotes, braces and brackets.
export function confirmedPassages(text, canon, query) {
  const groups = new Set(['characters', 'locations', 'items', 'organizations', 'relations']);
  const seen = new Set();
  const matches = [];
  const focus = query.toLowerCase();
  let depth = 0,
    group,
    start,
    index;
  for (const { 0: token, index: offset } of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    if (token[0] === '"') {
      if (depth === 1) group = JSON.parse(token);
    } else if (token === '[' || token === '{') {
      if (depth === 1) {
        if (token !== '[' || !groups.has(group)) group = null;
        if (group && seen.has(group)) return [];
        if (group) seen.add(group);
        index = 0;
      } else if (depth === 2 && token === '{') start = offset;
      depth++;
    } else if (--depth === 2 && token === '}' && group) {
      const row = canon[group]?.[index++];
      if (
        !row ||
        row.trust === 'auto' ||
        row.deleted ||
        row.deletedAt ||
        !(row.trust === 'confirmed' || row.trust === 'manual' || row.confirmed === true)
      )
        continue;
      const names = [row.name, row.label, ...(Array.isArray(row.aliases) ? row.aliases : [])]
        .filter((name) => typeof name === 'string' && name.trim().length >= 2 && name.length <= 80)
        .map((name) => name.trim().toLowerCase());
      const score = writingRelevance(focus, names);
      if (score) matches.push({ row, names, score, start, end: offset + 1 });
    }
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 8);
}

// Offsets refer to the full, unnormalized source including its original line endings.
export function writingExcerpt(text, { terms = [], limit, tail = false, range } = {}) {
  let start = range?.start ?? 0;
  let end = range?.end ?? text.length;
  if (!range && terms.length && !tail && text.length > limit) {
    let best = 0;
    for (const line of text.matchAll(/[^\r\n]+/g)) {
      const lower = line[0].toLowerCase();
      const hits = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
      if (hits.length <= best) continue;
      best = hits.length;
      start = line.index + Math.max(0, Math.min(...hits) - Math.floor(limit / 3));
      end = line.index + line[0].length;
    }
  }
  if (tail) start = Math.max(start, end - limit);
  end = Math.min(end, start + limit);
  const lowSurrogate = (i) => text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
  if (lowSurrogate(start)) start++;
  if (lowSurrogate(end)) end--;
  const excerpt = text.slice(start, end);
  return excerpt.trim() ? { start, end, excerpt } : null;
}

export function templateContext(proposal) {
  const value = proposal.promptTemplate;
  if (value === undefined) return '';
  if (value.version !== 1 || typeof value.body !== 'string' || !Array.isArray(value.unknownFields))
    throw new Error('任务模板快照无效，原稿保留。');
  return JSON.stringify({ template: value });
}

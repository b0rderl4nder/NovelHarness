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
  for (const { segment, isWordLike } of words.segment(parts.filter(Boolean).join('\n').slice(0, 4800))) {
    if (isWordLike && segment.length >= 2) terms.add(segment.toLowerCase());
    if (terms.size === 32) break;
  }
  return [...terms];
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

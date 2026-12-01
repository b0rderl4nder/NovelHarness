export const READING_POSITION_FILE = '.novel-reading-position.json';

export function normalizeReadingPosition(value) {
  if (
    typeof value?.path !== 'string' ||
    value.path.length > 240 ||
    !/^chapters\/.+\.(md|txt)$/.test(value.path) ||
    /[\\\u0000-\u001f\u007f]/.test(value.path) ||
    value.path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  if (value.position == null) return { path: value.path, position: null };
  const { caret, scrollTop, anchor } = value.position;
  if (
    !Number.isSafeInteger(caret) ||
    caret < 0 ||
    caret > 32 * 1024 * 1024 ||
    !Number.isFinite(scrollTop) ||
    scrollTop < 0 ||
    scrollTop > 100000000
  )
    return null;
  if (anchor !== undefined && (!Number.isSafeInteger(anchor) || anchor < 0 || anchor > 32 * 1024 * 1024))
    return null;
  return {
    path: value.path,
    position: { caret, scrollTop: Math.round(scrollTop), ...(anchor === undefined ? {} : { anchor }) },
  };
}

export function readReadingPosition(fs, root) {
  const file = root + '/' + READING_POSITION_FILE;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > 2048) return null;
    const bytes = fs.readFileSync(file);
    return normalizeReadingPosition(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return null;
  }
}

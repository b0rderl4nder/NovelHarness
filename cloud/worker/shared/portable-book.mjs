export const PORTABLE_BOOK_FORMAT = 'novelharness-portable-book-v2';
export const PORTABLE_BOOK_LIMIT = 32 * 1024 * 1024;

export function validRelativePath(path) {
  return (
    typeof path === 'string' &&
    path.length <= 2048 &&
    !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

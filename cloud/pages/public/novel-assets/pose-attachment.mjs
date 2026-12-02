export const POSE_ATTACHMENT_EVENT = 'novel:pose-attachment';

export async function queuePoseScreenshot(ctx, { bookId, sessionId, blob, label, signal } = {}) {
  if (!/^b-[a-f0-9]{32}$/.test(bookId) || typeof sessionId !== 'string' || !sessionId)
    throw new Error('没有可接收截图的作品对话。');
  if (!(blob instanceof Blob) || blob.type !== 'image/png' || !blob.size)
    throw new Error('截图未能生成，请重新截图。');
  if (signal?.aborted) throw new Error('已取消添加截图。');

  const isActive = () => {
    const row = ctx.sessions.list.getSnapshot().byId[sessionId];
    return (
      row?.cwd === '/workspace/novels/' + bookId &&
      row.retainedBy?.mainView > 0 &&
      !row.removed &&
      !!ctx.sessions.binding(sessionId)
    );
  };
  const changed = '当前作品或对话已切换。请回到原对话后重新添加截图。';
  if (!isActive()) throw new Error(changed);
  const pickers = [...document.querySelectorAll('.novel-author-input[data-session-id]')]
    .filter((dock) => dock.dataset.sessionId === sessionId)
    .flatMap((dock) => [...dock.querySelectorAll('input[data-novel-pose-attachment]')]);
  if (pickers.length !== 1) throw new Error('对话的附件入口尚未就绪，请稍后重试。');
  const picker = pickers[0];
  const title = typeof label === 'string'
    ? label.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60)
    : '';
  const file = new File([blob], (title ? '姿势-' + title : '角色姿势') + '.png', { type: 'image/png' });

  await new Promise((resolve, reject) => {
    let pending = true;
    function complete(message) {
      if (!pending) return;
      pending = false;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (message) reject(new Error(message));
      else resolve();
    }
    function abort() {
      complete('已取消添加截图。');
    }
    const timeout = setTimeout(() => complete('截图校验超时，请重试。'), 12000);
    signal?.addEventListener('abort', abort, { once: true });
    const isCurrent = () => pending && !signal?.aborted && picker.isConnected && isActive();
    if (!isCurrent()) return complete(changed);
    const unhandled = picker.dispatchEvent(new CustomEvent(POSE_ATTACHMENT_EVENT, {
      cancelable: true,
      detail: { sessionId, file, isCurrent, complete },
    }));
    if (unhandled) complete('对话的附件入口尚未就绪，请稍后重试。');
  });
}

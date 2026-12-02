import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POSE_ATTACHMENT_EVENT,
  queuePoseScreenshot,
} from '../pages/public/novel-assets/pose-attachment.mjs';

const bookId = 'b-' + '1'.repeat(32);
const sessionId = 'session-pose';
const screenshot = new Blob(
  [Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC3sAAAAASUVORK5CYII=', 'base64')],
  { type: 'image/png' },
);

function environment(t) {
  const row = { cwd: '/workspace/novels/' + bookId, retainedBy: { mainView: 1 } };
  const ctx = {
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }) },
      binding: (id) => (id === sessionId ? { ctx: {} } : undefined),
    },
  };
  const picker = Object.assign(new EventTarget(), { isConnected: true });
  const otherPicker = Object.assign(new EventTarget(), { isConnected: true });
  const dock = (id, target) => ({
    dataset: { sessionId: id },
    querySelectorAll(selector) {
      assert.equal(selector, 'input[data-novel-pose-attachment]');
      return [target];
    },
  });
  const oldDocument = globalThis.document;
  t.after(() => {
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  });
  globalThis.document = {
    querySelectorAll(selector) {
      assert.equal(selector, '.novel-author-input[data-session-id]');
      return [dock('another-session', otherPicker), dock(sessionId, picker)];
    },
  };
  return {
    picker,
    otherPicker,
    row,
    attach: (options = {}) => queuePoseScreenshot(ctx, { bookId, sessionId, blob: screenshot, ...options }),
  };
}

test('a PNG pose stays byte-identical and goes only to the original active book input', async (t) => {
  const { attach, picker, otherPicker } = environment(t);
  let selected;
  let wrongSession = false;
  otherPicker.addEventListener(POSE_ATTACHMENT_EVENT, () => { wrongSession = true; });
  picker.addEventListener(POSE_ATTACHMENT_EVENT, (event) => {
    event.preventDefault();
    const { file, isCurrent, complete } = event.detail;
    selected = { file, active: isCurrent(), session: event.detail.sessionId };
    complete(null);
  });
  await attach({ label: '斜侧/抱膝' });
  assert(selected.active);
  assert.equal(selected.session, sessionId);
  assert.equal(selected.file.name, '姿势-斜侧-抱膝.png');
  assert.equal(selected.file.type, 'image/png');
  assert.deepEqual(await selected.file.arrayBuffer(), await screenshot.arrayBuffer());
  assert.equal(wrongSession, false);
});

test('native refusal and closed or changed conversations are reported without queuing a screenshot', async (t) => {
  const { attach, picker, row } = environment(t);
  await assert.rejects(attach(), /附件入口尚未就绪/);
  let accepted = 0;
  picker.addEventListener(POSE_ATTACHMENT_EVENT, (event) => {
    event.preventDefault();
    accepted++;
    event.detail.complete('图片数量超过上限');
  });
  await assert.rejects(attach(), /图片数量超过上限/);
  await assert.rejects(attach({ blob: new Blob(['jpeg'], { type: 'image/jpeg' }) }), /截图未能生成/);
  row.retainedBy.mainView = 0;
  await assert.rejects(attach(), /对话已切换/);
  assert.equal(accepted, 1);
});

test('a cancelled capture or navigation invalidates screenshot intake during native decoding', async (t) => {
  const { attach, picker, row } = environment(t);
  let request;
  picker.addEventListener(POSE_ATTACHMENT_EVENT, (event) => {
    event.preventDefault();
    request = event.detail;
  });
  const controller = new AbortController();
  const cancelled = attach({ signal: controller.signal });
  assert(request.isCurrent());
  controller.abort();
  await assert.rejects(cancelled, /已取消/);
  assert.equal(request.isCurrent(), false);
  request.complete(null);

  const changed = attach();
  assert(request.isCurrent());
  row.cwd = '/workspace/novels/b-' + '2'.repeat(32);
  assert.equal(request.isCurrent(), false);
  request.complete('对话已切换');
  await assert.rejects(changed, /对话已切换/);
});

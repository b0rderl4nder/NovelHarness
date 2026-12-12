import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { fillEditor, openHistory, waitEditor, waitResponsiveLayout } from '../tests/editor-client.mjs';

// Same synthetic book and anonymous server as the offline/reconnect scenario.
// Exercise real CodeMirror events, browser storage and server revisions.
export async function verifyDraftContinuity({ page, context, origin, bookId, open, dismissNativeNotices }) {
  const endpoint = origin + '/api/novels/' + bookId + '/document';
  const first = 'chapters/00001.md',
    second = 'chapters/00002.md';
  const editorOf = (surface) => surface.getByRole('textbox', { name: '书稿正文', exact: true });
  const editor = editorOf(page);
  const button = (name, surface = page) => surface.getByRole('button', { name, exact: true });
  const status = page.locator('.novel-ms-status');
  const read = async (path = second) => {
    const response = await context.request.get(endpoint, { params: { path } });
    try {
      assert.equal(response.status(), 200);
      return await response.json();
    } finally {
      await response.dispose();
    }
  };
  const pending = () =>
    page.evaluate(async (id) => {
      const { pendingChapterPaths } = await import('/novel-assets/draft-cache.mjs');
      return pendingChapterPaths(id);
    }, bookId);
  const committed = async (text) => {
    await expect.poll(async () => (await read()).text, { timeout: 10000 }).toBe(text);
    await expect.poll(pending).toEqual([]);
    return read();
  };
  const reload = async (expected) => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitEditor(editor, expected);
  };
  const firstText = (await read(first)).text;
  const start = (await read()).text;
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 900 });
  await waitResponsiveLayout(page);
  await reload(start);
  await expect.poll(pending).toEqual([]);
  // A reading edition only needs chapters. A full backup must also notice
  // unpublished changes to settings, outlines and other book documents.
  assert.equal(
    await page.evaluate(async (id) => {
      const cache = await import('/novel-assets/draft-cache.mjs');
      const key = 'novel-unsubmitted:' + id + ':notes/draft-continuity.md';
      const draft = { hash: 'a'.repeat(64), baseText: '', text: '独立备份测试' };
      await cache.writeDraft(key, draft);
      try {
        await cache.assertBookSaved(id);
        return await cache.assertBookSaved(id, { includeDocuments: true }).then(
          () => false,
          (error) => error.message.includes('notes/draft-continuity.md'),
        );
      } finally {
        await cache.discardDraft(key, draft);
      }
    }, bookId),
    true,
  );

  const rapid = start + '\n\n切章时写下的信。';
  const failed = rapid + '\n\n断线时写下的信。';
  const gate = Promise.withResolvers();
  let outgoing = false,
    rapidRevision;
  const intercept = async (route) => {
    if (route.request().method() === 'PUT') {
      const data = route.request().postDataJSON();
      if (data.path === second && data.text === rapid) {
        outgoing = true;
        await gate.promise;
      }
      if (data.path === second && data.text === failed)
        return route.fulfill({ status: 503, json: { error: '模拟切章时保存失败' } });
    }
    return route.continue();
  };
  await page.route(endpoint, intercept);
  try {
    await fillEditor(editor, rapid);
    await button('上一章').click();
    await waitEditor(editor, firstText);
    await expect.poll(() => outgoing).toBe(true);
    assert.equal((await read()).text, start, 'The held write must not block opening another chapter.');
    assert.deepEqual(await pending(), [second]);
    await button('下一章').click();
    gate.resolve();
    await waitEditor(editor, rapid);
    rapidRevision = await committed(rapid);
    await expect(page.locator('.novel-conflict')).toHaveCount(0);
    await fillEditor(editor, failed);
    await button('上一章').click();
    await waitEditor(editor, firstText);
    await expect(page.locator('.novel-draft-alert')).toContainText('保存失败');
    assert.deepEqual(await pending(), [second]);
    const summary = page.locator('.novel-reading-export > summary');
    await summary.click();
    await button('下载成稿').click();
    await expect(page.locator('.novel-reading-export [role="status"]')).toContainText('00002.md');
    await summary.click();
    await reload(firstText);
    await expect(page.locator('.novel-draft-alert')).toBeVisible();
    assert.equal((await read()).text, rapid);
  } finally {
    gate.resolve();
    await page.unroute(endpoint, intercept);
  }
  await page.locator('.novel-draft-alert').click();
  await waitEditor(editor, failed);
  await committed(failed);
  const summary = page.locator('.novel-reading-export > summary');
  await summary.click();
  const [download] = await Promise.all([page.waitForEvent('download'), button('下载成稿').click()]);
  const parts = [];
  for await (const chunk of await download.createReadStream()) parts.push(chunk);
  assert.match(Buffer.concat(parts).toString('utf8'), /断线时写下的信/);
  await download.delete();
  await summary.click();

  // Wait past the actual 1500 ms debounce after reopening an explicit preview.
  const requireExplicitSave = async (draft, published) => {
    await expect(status).toContainText('需手动保存');
    await button('上一章').click();
    await waitEditor(editor, firstText);
    assert.deepEqual(await pending(), [second]);
    await button('下一章').click();
    await waitEditor(editor, draft);
    await reload(draft);
    await expect(status).toContainText('需手动保存');
    await page.waitForTimeout(1850);
    assert.equal((await read()).text, published);
    await button('保存正文').click();
    await committed(draft);
  };
  await openHistory(page);
  const history = page.getByRole('region', { name: '历史版本', exact: true });
  await history.getByRole('combobox', { name: '选择历史版本' }).selectOption(rapidRevision.hash);
  await button('载入此版本（尚未保存）', history).click();
  await waitEditor(editor, rapid);
  const restored = rapid + '\n\n从旧稿补回的内容。';
  await fillEditor(editor, restored);
  await requireExplicitSave(restored, failed);

  // Both pages open the same baseline. B renames and saves while A is
  // disconnected. B must not clear A's recovery data at either step.
  const peer = await context.newPage();
  const offline = (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, json: { error: '模拟本页离线' } })
      : route.continue();
  await page.route(endpoint, offline);
  const a = restored + '\n\n甲页的新线索。';
  let b;
  try {
    await dismissNativeNotices(peer);
    await peer.goto(origin + '/?view=library', { waitUntil: 'domcontentloaded' });
    await open(peer);
    await waitEditor(editorOf(peer), restored);
    await fillEditor(editor, a);
    await expect(status).toContainText('本机草稿已保留');
    await button('改标题', peer).click();
    await peer.getByRole('textbox', { name: '章节标题' }).fill('雾里的渡口');
    await button('保存标题', peer).click();
    await expect.poll(async () => (await read()).text).toContain('雾里的渡口');
    await expect(peer.locator('.novel-ms-status')).toContainText('标题已保存');
    assert.deepEqual(await pending(), [second]);
    b = (await read()).text + '\n\n乙页的修订。';
    await fillEditor(editorOf(peer), b);
    await button('保存正文', peer).click();
    await expect.poll(async () => (await read()).text).toBe(b);
    await expect(peer.locator('.novel-draft-alert')).toBeVisible();
    await peer.locator('.novel-draft-alert').click();
    await waitEditor(editorOf(peer), a);
    await button('退出预览', peer).click();
    await waitEditor(editorOf(peer), b);
    assert.deepEqual(await pending(), [second]);
  } finally {
    await peer.close();
    await page.unroute(endpoint, offline);
  }
  await page.bringToFront();
  await reload(a);
  await button('以云端为基线，手工合并').click();
  await expect(status).toContainText('需手动保存');
  const merged = b + '\n\n甲页的新线索。';
  await fillEditor(editor, merged);
  await requireExplicitSave(merged, b);
  await page.setViewportSize(viewport);
  await waitResponsiveLayout(page);
  return { rapidSwitch: true, exportAfterRecovery: true, history: true, manualMerge: true, twoTabs: true };
}

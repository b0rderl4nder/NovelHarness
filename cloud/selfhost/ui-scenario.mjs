import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { verifyIllustrationUi } from './illustration-ui-scenario.mjs';
import {
  openBookSection,
  openChapter,
  waitEditor,
  fillEditor,
  clickSidebarEntry,
  waitResponsiveLayout,
} from '../tests/editor-client.mjs';

export async function verifyWritingUi({ page, context, origin, book, prose }) {
  const shot = (name) => page.screenshot({ path: 'test-results/ui-' + name + '.png' });
  const palette = () =>
    page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--dsw-alias-bg-base').trim());
  const overflow = async () =>
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
  const search = page.getByRole('searchbox', { name: '搜索小说', exact: true });
  const library = page.locator('.novel-library');
  await expect(library).toHaveAttribute('data-shelf', 'rows');
  await page.getByRole('button', { name: '切换到卡片' }).click();
  await expect(library).toHaveAttribute('data-shelf', 'tiles');
  await page.getByRole('button', { name: '切换到列表' }).click();
  await expect(library).toHaveAttribute('data-shelf', 'rows');
  // Fresh profiles open in night mode even when the OS requests light.
  await expect.poll(palette).toBe('#111316');
  await search.fill('雨港');
  await expect(search).toHaveValue('雨港');
  await expect(page.locator('.book:visible')).toHaveCount(1);
  await search.fill('没有这个书名');
  await page.getByRole('heading', { name: '没有匹配的小说', exact: true }).waitFor();
  await expect(page.locator('.book:visible')).toHaveCount(0);
  await search.fill('');
  await expect(page.locator('.book:visible')).toHaveCount(3);
  const card = page.locator('.book[data-book-id="' + book.id + '"]');
  assert.equal(await card.getByRole('button', { name: '删除整本书', exact: true }).isVisible(), false);
  const menu = card.locator('.book-tools > summary');
  await menu.focus();
  await page.keyboard.press('Enter');
  await card.getByRole('button', { name: '改名', exact: true }).click();
  await card.getByRole('textbox', { name: '小说新书名', exact: true }).fill('取消操作不改书名');
  await card.getByRole('button', { name: '取消改名', exact: true }).click();
  assert.equal(await card.locator('h3').textContent(), '雨港来信');
  await card.getByRole('button', { name: '删除整本书', exact: true }).click();
  await page
    .getByRole('region', { name: '管理小说', exact: true })
    .getByRole('button', { name: '取消', exact: true })
    .click();
  assert.equal(await page.locator('.book').count(), 3);
  if ((await card.locator('.book-tools').getAttribute('open')) !== null) await menu.click();
  await page.locator('#new-book').click();
  await page.getByRole('textbox', { name: '书名', exact: true }).fill('取消的新作品');
  await page.getByRole('button', { name: '取消建书', exact: true }).click();
  assert.equal(await page.locator('.book').count(), 3);
  // Reproduce the reported mix: a long unbroken book name and one card with
  // conversation status. This DOM-only fixture never creates a paid session.
  const fixture = await page
    .locator('.book')
    .first()
    .evaluate((node) => {
      const title = node.querySelector('h3'),
        activity = node.querySelector('.book-activity');
      const previous = { title: title.textContent, html: activity.innerHTML, hidden: activity.hidden };
      title.textContent = 'b-88633d364b4cd7752937bab6040cc67e';
      activity.hidden = false;
      const row = document.createElement('div');
      row.className = 'book-session';
      const state = document.createElement('span');
      state.textContent = 'AI 已结束';
      const button = document.createElement('button');
      button.textContent = '查看对话';
      row.append(state, button);
      activity.replaceChildren(row);
      return previous;
    });
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await waitResponsiveLayout(page);
    await overflow();
    const toolbar = page.locator('.novel-library-tools');
    await expect(toolbar).toBeVisible();
    assert(
      await toolbar.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          [...el.querySelectorAll('button, .import-button')].every(
            (b) => !b.offsetWidth || (b.scrollWidth <= b.clientWidth + 1 && b.offsetHeight <= 52),
          ),
      ),
      'Library controls must not clip or wrap into vertical labels.',
    );
    const boxes = await page.locator('.book:visible').evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect(),
          actions = node.querySelector('.actions').getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          actions: actions.top,
          overflow: node.scrollWidth > node.clientWidth + 1,
        };
      }),
    );
    for (const box of boxes) {
      assert.equal(box.overflow, false, 'Book contents overflow the card.');
      for (const peer of boxes.filter((other) => Math.abs(other.top - box.top) < 1)) {
        assert(Math.abs(peer.bottom - box.bottom) < 1, 'Cards on the same row must have equal height.');
        assert(Math.abs(peer.actions - box.actions) < 1, 'Book actions must align on the same row.');
      }
    }
    await shot('library-' + width);
  }
  await page
    .locator('.book')
    .first()
    .evaluate((node, previous) => {
      node.querySelector('h3').textContent = previous.title;
      const activity = node.querySelector('.book-activity');
      activity.innerHTML = previous.html;
      activity.hidden = previous.hidden;
    }, fixture);
  await page.setViewportSize({ width: 1280, height: 900 });
  await waitResponsiveLayout(page);
  await card.getByRole('button', { name: '进入创作', exact: true }).click();
  await page.locator('.novel-manuscript').waitFor();
  assert.equal(
    await page.getByRole('button', { name: '当前作品', exact: true }).getAttribute('aria-current'),
    'page',
  );
  assert.equal(await page.getByTestId('dsh-purge-launch').isVisible(), false);
  await page.getByRole('button', { name: '收起导航', exact: true }).click();
  const centers = [];
  for (const name of ['展开导航', '当前作品']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    assert(box && box.width === 44 && box.height === 44);
    centers.push(box.x + box.width / 2);
  }
  assert(Math.abs(centers[0] - centers[1]) < 1);
  await shot('collapsed-desktop');
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await openChapter(page, 'chapters/00001.md');
  const editor = page.getByRole('textbox', { name: '书稿正文', exact: true });
  await waitEditor(editor, prose);
  await expect(page.locator('.novel-ms-body .novel-prose-editor')).toHaveCSS(
    'background-color',
    'rgb(27, 29, 32)',
  );
  await expect(page.getByRole('button', { name: '创作助手', exact: true })).toHaveCSS(
    'background-color',
    'rgb(232, 201, 77)',
  );
  await expect(page.locator('.novel-author-dock')).toBeHidden();
  await expect(page.locator('.novel-ms-tabs .novel-illustration-toolbar')).toBeVisible();
  const restoreSize = page.viewportSize();
  for (const size of [
    { width: 1366, height: 768 },
    { width: 390, height: 844 },
    { width: 320, height: 650 },
  ]) {
    await page.setViewportSize(size);
    await waitResponsiveLayout(page);
    await expect
      .poll(async () => (await page.locator('.novel-ms-body .cm-editor').boundingBox())?.height ?? 0)
      .toBeGreaterThan(size.height * (size.width === 320 ? 0.68 : 0.75));
    await overflow();
    const bounds = () => page.locator('.novel-ms-body .cm-editor').boundingBox();
    const baseline = await bounds();
    const control = (name) => page.getByRole('button', { name, exact: true });
    const launch = control('专注写作');
    await launch.click();
    await expect(control('退出专注')).toBeVisible();
    await expect(page.locator('.novel-desk-bar')).toBeHidden();
    await expect.poll(async () => (await bounds()).height).toBeGreaterThan(baseline.height + 40);
    await expect
      .poll(async () => {
        const box = await bounds();
        return Math.abs(box.x + box.width / 2 - size.width / 2);
      })
      .toBeLessThan(3);
    await control('展开章节目录').click();
    const chapterSearch = page.getByRole('searchbox', { name: '搜索章节', exact: true });
    await chapterSearch.fill('不存在的章节');
    await page.keyboard.press('Escape');
    await expect(control('退出专注')).toBeVisible();
    await expect(control('展开章节目录')).toBeFocused();
    await control('展开章节目录').click();
    await expect(chapterSearch).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(chapterSearch).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(launch).toBeVisible();
    await control('文稿选项').click();
    const menu = page.getByRole('navigation', { name: '书稿功能', exact: true });
    await expect(menu).toBeVisible();
    await expect.poll(async () => (await bounds()).height).toEqual(baseline.height);
    const sizeMenu = menu.getByRole('combobox', { name: '字号', exact: true });
    await sizeMenu.selectOption('20');
    await expect(editor).toHaveCSS('font-size', '20px');
    await sizeMenu.selectOption('auto');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await page.locator('.novel-reading-export > summary').click();
    await expect(page.locator('.novel-export-panel')).toBeVisible();
    await expect.poll(async () => (await bounds()).height).toEqual(baseline.height);
    await page.keyboard.press('Escape');
    await expect(page.locator('.novel-export-panel')).toBeHidden();
    const exportControl = page.locator('.novel-reading-export > summary');
    await expect(exportControl).toBeFocused();
    await exportControl.press('Enter');
    await page.keyboard.press('Escape');
    await expect(page.locator('.novel-export-panel')).toBeHidden();
    await overflow();
  }
  await page.setViewportSize(restoreSize);
  await waitResponsiveLayout(page);
  const localOutline = page.getByRole('button', { name: '本章章纲', exact: true });
  const outlineRegion = page.getByRole('region', { name: '本章章纲', exact: true });
  const returnToProse = page.getByRole('button', { name: '正文', exact: true });
  await localOutline.click();
  await expect(outlineRegion.locator('.novel-outline-chapter')).toHaveCount(1);
  await expect(outlineRegion).toContainText('林遥在渡口收到一封来信');
  await shot('chapter-workspace-outline-1280');
  await outlineRegion.getByRole('button', { name: '编辑章纲', exact: true }).click();
  await outlineRegion.getByRole('textbox', { name: '大纲概要', exact: true }).fill('来信约她去旧茶馆。');
  await page.getByRole('button', { name: '保存大纲', exact: true }).click();
  await expect(page.locator('.novel-ms-status')).toContainText('已保存');
  await returnToProse.click();
  await waitEditor(editor, prose);
  await openChapter(page, 'chapters/00002.md');
  await expect(editor).toContainText('夜风吹过空荡的渡口');
  const scroll = page.locator('.novel-ms-body .cm-scroller');
  await scroll.evaluate((node) => {
    node.scrollTop = 390;
  });
  await expect
    .poll(() =>
      page.evaluate(
        (id) => JSON.parse(localStorage.getItem('novel-chapter-position:' + id))?.position?.scrollTop,
        book.id,
      ),
    )
    .toBeGreaterThan(200);
  await localOutline.click();
  await expect(outlineRegion).toContainText('林遥回到渡口。');
  await returnToProse.click();
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(editor).toContainText('夜风吹过空荡的渡口');
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(200);
  await openChapter(page, 'chapters/00001.md');
  await waitEditor(editor, prose);
  await verifyIllustrationUi({ page, context, origin, book, editor, prose });
  const changed = prose + '\n\n她将回信收好，起身去开门。';
  await fillEditor(editor, changed);
  await editor.press('ControlOrMeta+s');
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.novel-ms-status')].some((e) => e.textContent.includes('已保存')),
  );
  const saved = await context.request.get(
    origin + '/api/novels/' + book.id + '/document?path=chapters/00001.md',
  );
  assert.equal(saved.status(), 200);
  assert.equal((await saved.json()).text, changed);
  await saved.dispose();
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await waitResponsiveLayout(page);
    await overflow();
    const box = await editor.boundingBox();
    assert(box && box.width > Math.min(width - 60, 240), 'Writer became too narrow.');
    await shot('manuscript-' + width);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await expect(button('书友共讨')).toHaveCount(0);
    await button('创作助手').click();
    await expect(button('创作对话')).toHaveAttribute('aria-pressed', 'true');
    const dock = page.locator('.novel-author-dock');
    await expect(dock).toBeVisible();
    const dockBox = await dock.boundingBox();
    const tools = button('写作工具');
    await tools.press('Enter');
    for (const name of ['写作', '审稿', '检查前后矛盾', '润色本章', '写章节收尾'])
      await expect(button(name)).toBeVisible();
    await overflow();
    await expect(page.locator('.nh-writing-pop')).toBeInViewport({ ratio: 0.99 });
    await shot('tools-' + width);
    assert.deepEqual(await dock.boundingBox(), dockBox);
    await page.keyboard.press('Escape');
    await expect(tools).toBeFocused();
    await expect(button('审稿')).toBeHidden();
    await tools.click();
    const reader = page.getByRole('region', { name: '书友共讨' });
    await page.getByRole('button', { name: '书友共讨', exact: true }).click();
    await expect(reader).toBeVisible();
    await expect(dock).toBeHidden();
    await expect(button('清空聊天')).toBeHidden();
    await expect(tools).toBeHidden();
    await expect(reader.getByRole('button', { name: '人物选择' })).toBeEnabled();
    await overflow();
    await shot('reader-' + width);
    if (width === 1280) {
      const target = '**/api/novels/' + book.id + '/reader-discussion';
      const stub = async (route) => {
        const input = route.request().postDataJSON();
        assert.equal(input.path, 'chapters/00001.md');
        assert(input.hash);
        if (input.question === '第二个问题') {
          assert.equal(input.history.at(-1).answer, '那封信让我一直惦记着。');
          return route.fulfill({ status: 409, json: { error: '已保存的正文有更新，请重新开始讨论。' } });
        }
        await route.fulfill({
          contentType: 'application/x-ndjson',
          body: [
            { scope: { version: 'abc', characters: 90, first: 1, last: 1 } },
            { text: '那封信让我一直惦记着。' },
            { done: true },
          ]
            .map((row) => JSON.stringify(row) + '\n')
            .join(''),
        });
      };
      await page.route(target, stub);
      await reader.getByRole('button', { name: '人物选择' }).click();
      await expect(reader.getByText('那封信让我一直惦记着。')).toBeVisible();
      const field = reader.getByRole('textbox', { name: '和书友聊聊' });
      await reader.getByRole('button', { name: '交给助手' }).click();
      await expect(page.locator('.novel-author-input')).toContainText('那封信让我一直惦记着。');
      await button('书友共讨').click();
      await reader.getByRole('button', { name: '交给助手' }).click();
      await expect(reader.getByRole('alert')).toContainText('未发送');
      await field.fill('第二个问题');
      await button('创作对话').click();
      await expect(button('审稿')).toBeHidden();
      await button('书友共讨').click();
      await expect(field).toHaveValue('第二个问题');
      await expect(reader.getByText('那封信让我一直惦记着。')).toBeVisible();
      await reader.getByRole('button', { name: '发送' }).click();
      await expect(reader.getByRole('alert')).toContainText('正文有更新');
      await expect(field).toHaveValue('第二个问题');
      await reader.getByRole('button', { name: '清空讨论' }).click();
      await expect(field).toHaveValue('第二个问题');
      await expect(reader.getByRole('alert')).toHaveCount(0);
      await field.fill('');
      await page.unroute(target, stub);
    }
    await button('返回书稿').click();
    await expect(reader).not.toBeVisible();
    await waitEditor(editor, changed);
    if (width === 390) {
      await localOutline.click();
      await expect(outlineRegion).toContainText('来信约她去旧茶馆。');
      await overflow();
      await shot('chapter-workspace-outline-390');
      await returnToProse.click();
      await waitEditor(editor, changed);
    }
    for (const name of ['大纲', '设定', '提示词']) {
      await openBookSection(page, name);
      await page.locator('.novel-ms-tabs[aria-busy="false"]').waitFor();
      if (name === '设定')
        assert.equal(
          await page.getByLabel('提示词编辑器', { exact: true }).count(),
          0,
          'Switching back to reference must not retain the prompt document.',
        );
      await overflow();
      await shot((name === '大纲' ? 'outline' : name === '设定' ? 'reference' : 'prompts') + '-' + width);
    }
    await page.getByRole('button', { name: '正文', exact: true }).click();
    await waitEditor(editor, changed);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await waitResponsiveLayout(page);
  await page.getByRole('button', { name: '创作助手', exact: true }).click();
  await expect(page.getByRole('complementary', { name: '创作助手对话', exact: true })).toBeVisible();
  assert.equal(
    await page.locator('[data-testid="dsh-purge-tab-chip"], [data-testid="dsh-purge-launch"]').count(),
    0,
  );
  await shot('assistant-desktop');
  await overflow();
  // Use a wide desk for the two-pane interaction, including expanded navigation.
  await page.setViewportSize({ width: 1600, height: 900 });
  await waitResponsiveLayout(page);
  const splitter = page.getByRole('separator', { name: '调整书稿与助手宽度', exact: true });
  await expect(splitter).toBeVisible();
  const assistant = page.getByRole('complementary', { name: '创作助手对话', exact: true });
  const beforeWidth = (await assistant.boundingBox()).width;
  const verifyComposer = async () => {
    const input = await page.locator('.novel-author-dock').boundingBox();
    const chat = await assistant.boundingBox();
    const proseBox = await page.locator('.novel-ms-body .cm-editor').boundingBox();
    assert(Math.abs(input.x - chat.x) < 2 && Math.abs(input.width - chat.width) < 2);
    assert(
      proseBox.y + proseBox.height > input.y + input.height - 40,
      'Chat must not take space below the manuscript.',
    );
    assert(await page.locator('.novel-author-input').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  };
  await verifyComposer();
  const composer = page.locator('[contenteditable="true"]:not(.cm-content):visible').first();
  await composer.fill('调整面板时保留的未发送创作要求');
  const proseRect = await editor.boundingBox();
  await page.getByRole('button', { name: '书友共讨', exact: true }).click();
  await shot('reader-split');
  assert.deepEqual(await editor.boundingBox(), proseRect);
  await page.getByRole('button', { name: '创作对话', exact: true }).click();
  await expect(composer).toHaveText('调整面板时保留的未发送创作要求');
  const retainedNode = await assistant.evaluateHandle((node) => node.firstElementChild);
  const handle = await splitter.boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 100);
  await page.mouse.down();
  await page.mouse.move(handle.x - 140, handle.y + 100, { steps: 8 });
  await page.mouse.up();
  const resizedWidth = (await assistant.boundingBox()).width;
  assert(resizedWidth > beforeWidth + 100, 'Dragging must widen the actual native assistant.');
  await verifyComposer();
  assert.equal(
    await assistant.evaluate((node, child) => node.firstElementChild === child, retainedNode),
    true,
  );
  await expect(composer).toHaveText('调整面板时保留的未发送创作要求');
  await splitter.focus();
  await page.keyboard.press('ArrowRight');
  assert((await assistant.boundingBox()).width < resizedWidth - 15);
  const rememberedWidth = (await assistant.boundingBox()).width;
  await page.getByRole('button', { name: '返回书稿', exact: true }).click();
  await page.getByRole('button', { name: '创作助手', exact: true }).click();
  await expect(splitter).toBeVisible();
  assert(Math.abs((await assistant.boundingBox()).width - rememberedWidth) < 3);
  // Cancel a captured drag instead of persisting an accidental change.
  const again = await splitter.boundingBox();
  await page.mouse.move(again.x + 5, again.y + 100);
  await page.mouse.down();
  await page.mouse.move(again.x - 100, again.y + 100);
  await splitter.dispatchEvent('pointercancel');
  await page.mouse.up();
  assert(Math.abs((await assistant.boundingBox()).width - rememberedWidth) < 3);
  await splitter.dblclick();
  assert((await assistant.boundingBox()).width < rememberedWidth - 80);
  await composer.fill('');
  await retainedNode.dispose();
  await shot('assistant-resized');
  await page.setViewportSize({ width: 390, height: 900 });
  await waitResponsiveLayout(page);
  await expect(splitter).toBeHidden();
  await expect(assistant).toBeVisible();
  await overflow();
  await page.setViewportSize({ width: 1280, height: 900 });
  await waitResponsiveLayout(page);
  await page.getByRole('button', { name: '返回书稿', exact: true }).click();
  await clickSidebarEntry(page, 'button', '设置');
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('button', { name: '插图生成', exact: true }).click();
  await expect(settings.getByText('此部署未配置 ComfyUI。', { exact: true })).toBeVisible();
  await settings.getByRole('button', { name: '通用设置', exact: true }).click();
  await settings.getByRole('button', { name: '浅色', exact: true }).click();
  await expect.poll(palette).toBe('#ebedef');
  await expect(page.locator('.novel-ms-body .novel-prose-editor')).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)',
  );
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await shot('manuscript-light');
  await page.getByRole('button', { name: '创作助手', exact: true }).click();
  await page.getByRole('button', { name: '写作工具', exact: true }).click();
  await shot('tools-light');
  await page.getByRole('button', { name: '书友共讨', exact: true }).click();
  await expect(page.getByRole('region', { name: '书友共讨' })).toBeVisible();
  await shot('reader-light');
  await page.getByRole('button', { name: '返回书稿', exact: true }).click();
  await expect(page.getByRole('region', { name: '书友共讨' })).not.toBeVisible();
  await clickSidebarEntry(page, 'button', '设置');
  await settings.getByRole('button', { name: '通用设置', exact: true }).click();
  await settings.getByRole('button', { name: '深色', exact: true }).click();
  await expect.poll(palette).toBe('#111316');
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 390, height: 600 });
  await waitResponsiveLayout(page);
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await page.getByRole('button', { name: '关闭导航', exact: true }).click({ position: { x: 10, y: 120 } });
  await editor.focus();
  await overflow();
  await shot('short-phone');
  const blockingRequests = [];
  const observeNavigation = (req) => {
    if (req.resourceType() === 'document' || /\/api\/auth\//.test(new URL(req.url()).pathname))
      blockingRequests.push(req.resourceType());
  };
  page.on('request', observeNavigation);
  try {
    for (let count = 0; count < 3; count++) {
      await clickSidebarEntry(page, 'link', '小说库');
      await page.locator('.book[data-book-id="' + book.id + '"] .open-book').click();
      await page.locator('.novel-manuscript[data-book-id="' + book.id + '"]').waitFor();
    }
    assert.deepEqual(blockingRequests, [], 'Returning home must not reload the document or check login.');
  } finally {
    page.off('request', observeNavigation);
  }
  await page.getByRole('button', { name: '创作助手', exact: true }).click();
  await page.evaluate(() => {
    window.__originalViewport = window.visualViewport;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: Object.assign(new EventTarget(), { height: 380, offsetTop: 0, scale: 1 }),
    });
    window.dispatchEvent(new Event('resize'));
  });
  await expect(page.locator('html')).toHaveAttribute('data-novel-visible-viewport', '');
  const dock = page.locator('.novel-author-dock');
  assert((await dock.boundingBox()).y + (await dock.boundingBox()).height <= 381);
  const plus = page.locator('.novel-author-input button[aria-haspopup="listbox"]').first();
  await plus.tap();
  const file = page.getByRole('option', { name: /添加文件|上传文件|File/i }).first();
  await expect(file).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await file.tap();
  await (
    await chooser
  ).setFiles({
    name: 'mobile-image.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC3sAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  await expect(page.locator('.novel-author-input img[src^="blob:"]')).toHaveCount(1);
  await shot('mobile-image-keyboard');
  await page.evaluate(() => {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: window.__originalViewport });
    delete window.__originalViewport;
    window.dispatchEvent(new Event('resize'));
  });
  await page.setViewportSize({ width: 1280, height: 850 });
  const picker = page.getByRole('dialog', { name: '书稿与对话' });
  const buttonIn = (root, name) => root.getByRole('button', { name, exact: true });
  const create = async (name, goal) => {
    await page.locator('.nh-new-chat').click();
    await expect(buttonIn(picker, '空白新稿')).toHaveAttribute('aria-pressed', 'true');
    await picker.getByLabel('新稿名称').fill(name);
    if (goal) {
      await buttonIn(picker, '借用素材').click();
      const source = picker.getByLabel('素材来源');
      if (await source.count()) await source.selectOption(book.id);
      await buttonIn(picker, '背景与人物设定').click();
      const text = picker.locator('textarea');
      await expect(text).toHaveValue(/林遥/);
      await text.fill('沿海小城，渡口与旧邮局。');
      if (goal === '提炼') {
        await buttonIn(picker, '请助手提炼').click();
        await picker.getByLabel('提取要求').fill('只提炼港口');
      }
      await picker.locator('section').evaluate((node) => (node.scrollTop = node.scrollHeight));
      await shot('borrow-' + goal);
    } else {
      await page.setViewportSize({ width: 320, height: 670 });
      await overflow();
      await shot('blank-manuscript');
    }
    const response = page.waitForResponse((res) => res.url().endsWith('/bootstrap'));
    await picker.locator('button[type=submit]').click();
    const result = await response;
    assert.equal(result.status(), 200);
    const child = (await result.json()).book;
    assert.equal(child.manuscriptOf, book.id);
    await expect(page.locator('.novel-ms-heading strong').first()).toHaveText(name, { timeout: 15000 });
    await expect(page.locator('.nh-new-chat')).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 850 });
    return child;
  };
  const doc = async (id, path) =>
    (
      await (
        await context.request.get(origin + '/api/novels/' + id + '/document?path=' + encodeURIComponent(path))
      ).json()
    ).text;
  const original = await doc(book.id, 'chapters/00001.md');
  const blank = await create('远山');
  assert.equal(await doc(blank.id, 'outline.json'), '[]');
  assert(!(await doc(blank.id, 'setting.md')).includes('林遥'));
  assert.equal(await doc(blank.id, 'seed.md'), '');
  const before = await page.locator('.novel-author-input').getAttribute('data-session-id');
  await page.locator('.nh-new-chat').click();
  await buttonIn(picker, '继续当前稿').click();
  await buttonIn(picker, '开始新对话').click();
  await expect(picker).not.toBeVisible();
  await expect(page.locator('.novel-author-input')).not.toHaveAttribute('data-session-id', before);
  const borrowed = await create('另一座城', '沿用');
  const copied = await doc(borrowed.id, 'setting.md');
  assert(copied.includes('旧邮局') && !copied.includes('林遥'));
  const distilled = await create('提炼试稿', '提炼');
  await expect(page.locator('.novel-author-input')).toContainText('只提炼港口');
  assert(!(await doc(distilled.id, 'setting.md')).includes('旧邮局'));
  await page.locator('.nh-switch-manuscript').click();
  await expect(picker.locator('.nh-draft-list button')).toHaveCount(4);
  await shot('switch-manuscript');
  await picker.locator('.nh-draft-list button').filter({ hasText: '原稿' }).click();
  await expect(page.locator('.novel-ms-heading strong').first()).toHaveText('雨港来信');
  assert.equal(await doc(book.id, 'chapters/00001.md'), original);
  await clickSidebarEntry(page, 'link', '小说库');
  await expect(page.locator('.book')).toHaveCount(3);
  await expect(page.getByLabel('选择书稿')).toHaveValue(book.id);
  await page.getByLabel('选择书稿').selectOption(borrowed.id);
  await expect(page.locator('.book[data-book-id="' + borrowed.id + '"]')).toBeVisible();
  await shot('manuscript-shelf');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('选择书稿')).toHaveValue(borrowed.id);
  await page.getByRole('searchbox', { name: '搜索小说' }).fill('提炼试稿');
  await expect(page.locator('.book:visible')).toHaveCount(1);
  await page.getByRole('searchbox', { name: '搜索小说' }).fill('');
  await page.getByLabel('选择书稿').selectOption(book.id);
  await expect(page.locator('.book[data-book-id="' + book.id + '"]')).toBeVisible();
  await page.locator('.book[data-book-id="' + book.id + '"] .open-book').click();
  await expect(page.locator('.nh-switch-manuscript')).toBeVisible();

  return {
    manuscripts: true,
    searched: true,
    managementCancel: true,
    saveVerified: true,
    layouts: [1280, 768, 390, 320],
    lightAndDark: true,
    assistantDragAndKeyboard: true,
    touchFilePickerAndImagePreview: true,
    chapterIllustrations: true,
  };
}

// End-to-end pose review using the prepared candidate and the official DSH
// browser session. Every provider call is served by the loopback fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { loadDeploymentConfig } from '../selfhost/config.mjs';
import { makeBookBundle } from '../pages/public/novel-assets/bundle.mjs';
import { POSE_EXAMPLES } from '../pages/public/novel-assets/pose-rig.mjs';
import { startModelFixture } from './fixtures/model-server.mjs';

const serve = process.argv.includes('--serve');
const output = resolve(process.env.NOVEL_POSE_OUTPUT ?? 'test-results/pose-preview');
const { runtimeDirectory } = await loadDeploymentConfig();
const load = (path) => import(pathToFileURL(join(runtimeDirectory, path)));
assert(JSON.parse(await readFile(join(runtimeDirectory, '.anonymous-host.json'), 'utf8')).prepared);
await mkdir(output, { recursive: true });
process.chdir(runtimeDirectory);
const scope = resolve('data/official-validation/integration');
const fixtureStateFlag = process.argv.indexOf('--fixture-state');
const state =
  fixtureStateFlag === -1
    ? await mkdtemp(join(scope, 'pose-review-'))
    : resolve(process.argv[fixtureStateFlag + 1]);
assert.equal(dirname(state), scope);
if (process.platform === 'win32' && !serve && fixtureStateFlag === -1) {
  // Windows keeps the native DSH module loaded until its owning process exits.
  // Run the fixture there, then remove the fixture from the launcher.
  const child = spawn(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url), '--fixture-state', state],
    {
      windowsHide: true,
      stdio: 'inherit',
      env: { ...process.env, NOVEL_RUNTIME_DIR: runtimeDirectory, NOVEL_POSE_OUTPUT: output },
    },
  );
  let code;
  try {
    code = await new Promise((resolveExit, reject) => {
      child.once('error', reject);
      child.once('exit', (status) => resolveExit(status ?? 1));
    });
  } finally {
    await rm(state, { recursive: true, force: true, maxRetries: 3 });
  }
  process.exit(code);
}
const home = join(state, 'home');
const sqlite = join(state, 'main.sqlite');
const [{ startOfficialNovel }, { startNovelWeb }, { createEmptyNovelStorage }, { bootstrapBook }] =
  await Promise.all([
    load('cloud/official/novel/runtime.mjs'),
    load('cloud/official/novel/web.mjs'),
    load('cloud/official/novel/storage.mjs'),
    load('data/official-validation/integration/baseline/worker/book-catalog.mjs'),
  ]);

const book = await makeBookBundle(null, {
  title: '角色姿势 · 样例',
  seed: '暮色中，行人停下脚步，向身后赶来的伙伴招手。',
});
const first = '让角色停下脚步，微微回身，抬起右手招手，左臂自然放下。';
const followup = '保持站姿和躯干角度，只把右手放低一点。';
const compare = '换成双膝下蹲，右手向地面拾物。';
const imagePrompt = '看这张姿势截图，描述人物身体的朝向。';
const ownerKey = 'fixture-only-pose-preview-owner-secret-2026';
const pin = '815264';
const model = await startModelFixture();
const modelPose = (pose) => {
  const { root, rootYaw, joints, label, description } = pose;
  return { root, rootYaw, joints, label, description };
};
const task = model.register({
  marker: first,
  steps: [
    { name: 'novel_pose', input: { action: 'schema' }, expected: 'rightShoulder' },
    {
      name: 'novel_pose',
      input: { action: 'set', pose: modelPose(POSE_EXAMPLES[0]) },
      expected: '"status":"pose-ready"',
    },
  ],
  finalText: '已经摆好回身招手的姿势。',
});
const patch = model.register({
  marker: followup,
  steps: [
    { name: 'novel_pose', input: { action: 'inspect' }, expected: '"status":"pose-ready"' },
    {
      name: 'novel_pose',
      input: ({ task, results }) => {
        const previous = JSON.parse(results.get('fixture_' + task.id + '_0').text);
        assert.equal(previous.pose.joints.head[0], POSE_EXAMPLES[0].joints.head[0] + 8);
        assert.equal(previous.pose.framing, 'waist-up');
        assert.equal(previous.pose.figure, 'realistic-adult-female');
        const [pitch, yaw, roll] = previous.pose.joints.rightShoulder;
        return {
          action: 'patch',
          expected_revision: previous.revision,
          pose: {
            label: '放低右手',
            description: '保持原站姿，右手稍微放低。',
            joints: { rightShoulder: [pitch, yaw, roll + 12] },
          },
        };
      },
      expected: '"status":"pose-ready"',
    },
  ],
  finalText: '保留了原站姿，右手已放低。',
});
model.register({
  marker: compare,
  steps: [
    {
      name: 'novel_pose',
      input: { action: 'set', pose: modelPose(POSE_EXAMPLES[1]) },
      expected: '"status":"pose-ready"',
    },
  ],
  finalText: '已换成下蹲拾物。',
});

let suppliedImage = false;
const screenshotRead = model.register({
  marker: imagePrompt,
  observe(body) {
    for (const message of body.messages ?? []) {
      if (message.role !== 'user' || !Array.isArray(message.content)) continue;
      suppliedImage ||= message.content.some(
        (block) =>
          (block.type === 'image' && block.source?.media_type?.startsWith('image/') && !!block.source.data) ||
          (block.type === 'image_url' && block.image_url?.url?.startsWith('data:image/')),
      );
    }
  },
  finalText: '截图已随这条消息送进对话。',
});

let app, web, browser, page, serving;
let stage = '准备隔离工作台';
try {
  await createEmptyNovelStorage(sqlite, { dataRoot: state });
  app = await startOfficialNovel({ sqlite, home, fixtureEndpoint: model.url });
  bootstrapBook(app.storage.fs, app.storage.db, book.manifest.id, book);
  web = await startNovelWeb(app, { ownerKey, home });
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : {}),
    args: [
      '--disable-background-networking',
      '--disable-extensions',
      '--enable-unsafe-swiftshader',
      '--js-flags=--max-old-space-size=192',
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === web.origin || ['data:', 'blob:'].includes(url.protocol)
      ? route.continue()
      : route.abort();
  });
  const login = await context.request.post(web.origin + '/api/auth/recover', {
    headers: { origin: web.origin },
    data: { accessKey: ownerKey, newPin: pin, confirmPin: pin },
  });
  assert.equal(login.status(), 200);
  await login.dispose();
  page = await context.newPage();
  page.setDefaultTimeout(30000);
  for (const label of ['继续', 'Continue', '稍后配置', 'Configure later']) {
    const button = page.getByRole('button', { name: label, exact: true }).first();
    await page.addLocatorHandler(button, () => button.click({ timeout: 2000 }).catch(() => {}), {
      noWaitAfter: true,
      times: 1,
    });
  }
  const accept = page.getByRole('button', { name: /我已知晓并继续|I understand/ });
  await page.addLocatorHandler(accept, async () => {
    await page.getByRole('checkbox').first().check();
    await accept.click();
  });
  stage = '打开隔离作品';
  await page.goto(web.origin + '/?novel=' + book.manifest.id, { waitUntil: 'commit' });
  await page.locator('.novel-manuscript').waitFor();
  const composer = page.locator('.novel-author-input [contenteditable="true"]:not(.cm-content)');
  if (!(await composer.isVisible()))
    await page.getByRole('button', { name: '创作助手', exact: true }).click();
  async function send(text) {
    await composer.fill(text);
    await composer.press('Enter');
  }
  function card(title) {
    return page.getByRole('region', { name: '助手摆好的姿势' }).filter({ hasText: title });
  }

  stage = '描述并摆好第一个姿势';
  await send(first);
  await page.getByText(task.finalText, { exact: true }).waitFor();
  assert.equal(task.completedSteps, 2);
  await card('回身招手').getByRole('button', { name: '查看 3D 姿势' }).click();
  const viewer = page.getByRole('dialog', { name: '回身招手' });
  const canvas = viewer.locator('canvas');
  const raster = () => canvas.evaluate((element) => element.toDataURL());
  await expect(viewer.getByRole('button', { name: '下载截图' })).toBeEnabled();
  await page.screenshot({ path: join(output, 'preview-desktop.png') });
  const figures = viewer.getByRole('combobox', { name: '素体' });
  for (const [value, filename] of [
    ['realistic-child-male', 'pose-child-male.glb'],
    ['realistic-child-female', 'pose-child-female.glb'],
    ['anime-adult-male', 'pose-anime-adult-male.glb'],
    ['anime-adult-female', 'pose-anime-adult-female.glb'],
    ['anime-child-neutral', 'pose-anime-child-neutral.glb'],
  ]) {
    stage = '加载并核对素体 ' + value;
    const modelResponse = page.waitForResponse((response) => response.url().endsWith('/' + filename));
    await figures.selectOption(value);
    const asset = await modelResponse;
    assert.equal(asset.status(), 200);
    assert.equal(asset.headers()['content-type'], 'model/gltf-binary');
    await expect(viewer.getByRole('button', { name: '下载截图' })).toBeEnabled();
    await canvas.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await page.screenshot({ path: join(output, 'preview-' + value + '.png') });
    if (value === 'anime-child-neutral') {
      await viewer.getByRole('button', { name: '微调', exact: true }).click();
      const parts = viewer.getByRole('combobox', { name: '部位' });
      await expect(parts.getByRole('option', { name: '腰' })).toHaveCount(1);
      await expect(parts.getByRole('option', { name: '胸' })).toHaveCount(0);
      await viewer.getByRole('button', { name: '微调', exact: true }).click();
    }
  }
  await figures.selectOption('realistic-adult-male');
  await expect(viewer.getByRole('button', { name: '下载截图' })).toBeEnabled();
  stage = '旋转、切换视角并导出 PNG';
  const before = await raster();
  await viewer.getByRole('button', { name: '侧面', exact: true }).click();
  await expect.poll(raster).not.toBe(before);
  const side = await raster();
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 28, { steps: 5 });
  await page.mouse.up();
  await expect.poll(raster).not.toBe(side);
  await viewer.getByRole('button', { name: '斜侧', exact: true }).click();
  const download = page.waitForEvent('download');
  await viewer.getByRole('button', { name: '下载截图' }).click();
  const image = join(output, '回身招手.png');
  await (await download).saveAs(image);
  const png = await readFile(image);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 1440);
  assert.equal(png.readUInt32BE(20), 1440);
  await viewer.getByRole('button', { name: '关闭姿势预览' }).click();

  stage = '微调、保存并交给助手';
  await card('回身招手').getByRole('button', { name: '查看 3D 姿势' }).click();
  await expect(viewer.getByRole('button', { name: '微调', exact: true })).toBeEnabled();
  await viewer.getByRole('button', { name: '微调', exact: true }).click();
  const unedited = await raster();
  const requested = page.waitForResponse((response) => response.url().endsWith('/pose-adult-female.glb'));
  await figures.selectOption('realistic-adult-female');
  const femaleModel = await requested;
  assert.equal(femaleModel.status(), 200);
  assert.equal(femaleModel.headers()['content-type'], 'model/gltf-binary');
  await expect(viewer.getByRole('button', { name: '下载截图' })).toBeEnabled();
  const editPanel = viewer.getByRole('region', { name: '微调姿势' });
  await editPanel.getByRole('combobox', { name: '部位' }).selectOption('head');
  const head = editPanel.getByRole('spinbutton', { name: '头 X 轴角度' });
  await head.fill(String(POSE_EXAMPLES[0].joints.head[0] + 8));
  await head.press('Enter');
  await editPanel.getByRole('button', { name: '半身', exact: true }).click();
  await expect.poll(raster).not.toBe(unedited);
  await editPanel.getByRole('button', { name: '保存姿势' }).click();
  await expect(viewer.getByText('已保存为本书姿势，助手可以接着修改。')).toBeVisible();
  await page.screenshot({ path: join(output, 'manual-adjustment.png') });
  await viewer.getByRole('button', { name: '关闭姿势预览' }).click();

  stage = '刷新后载入已保存的体型和角度';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.novel-manuscript').waitFor();
  if (!(await composer.isVisible()))
    await page.getByRole('button', { name: '创作助手', exact: true }).click();
  await card('回身招手').getByRole('button', { name: '查看 3D 姿势' }).click();
  await expect(viewer.getByRole('button', { name: '微调', exact: true })).toBeEnabled();
  await viewer.getByRole('button', { name: '微调', exact: true }).click();
  await editPanel.getByRole('button', { name: '载入当前姿势' }).click();
  await expect(figures).toHaveValue('realistic-adult-female');
  await expect(head).toHaveValue(String(POSE_EXAMPLES[0].joints.head[0] + 8));
  await viewer.getByRole('button', { name: '关闭姿势预览' }).click();

  stage = '保留站姿并局部调整';
  await send(followup);
  await page.getByText(patch.finalText, { exact: true }).waitFor();
  assert.equal(patch.completedSteps, 2);
  await card('放低右手').getByRole('button', { name: '查看 3D 姿势' }).waitFor();
  stage = '回传 PNG 到原生对话';
  await composer.fill(imagePrompt);
  await card('放低右手').getByRole('button', { name: '查看 3D 姿势' }).click();
  const currentViewer = page.getByRole('dialog', { name: '放低右手' });
  await expect(currentViewer.getByRole('combobox', { name: '素体' })).toHaveValue('realistic-adult-female');
  const attach = currentViewer.getByRole('button', { name: '截图加入对话' });
  await expect(attach).toBeEnabled();
  await attach.click();
  await expect(currentViewer).toBeHidden();
  await expect(composer).toHaveText(imagePrompt);
  await expect(page.locator('.novel-author-input img[src^="blob:"]')).toHaveCount(1);
  await composer.press('Enter');
  await page.getByText(screenshotRead.finalText, { exact: true }).waitFor();
  assert(suppliedImage, 'The existing model request must receive the screenshot as image content.');

  stage = '单书备份恢复姿势参数';
  const restoredPose = await page.evaluate(async (bookId) => {
    const { makeWorkspaceClient } = await import('/novel-assets/workspace.mjs');
    const client = makeWorkspaceClient();
    const read = async (id) => {
      const response = await fetch('/api/novels/' + id + '/pose');
      if (!response.ok) throw new Error('读取本书姿势失败：' + response.status);
      return response.json();
    };
    const original = await read(bookId);
    const file = await client.portableBackup(bookId);
    const { book } = await client.restorePortableBackup(file);
    return { original, copy: await read(book.id) };
  }, book.manifest.id);
  assert.equal(restoredPose.original.status, 'pose-ready');
  assert.equal(restoredPose.copy.status, 'pose-ready');
  assert.notEqual(restoredPose.copy.bookId, restoredPose.original.bookId);
  assert.equal(restoredPose.copy.revision, restoredPose.original.revision);
  assert.deepEqual(restoredPose.copy.pose, restoredPose.original.pose);

  stage = '移动端预览';
  await page.setViewportSize({ width: 390, height: 844 });
  await card('回身招手').getByRole('button', { name: '查看 3D 姿势' }).click();
  await expect(viewer.getByRole('button', { name: '下载截图' })).toBeEnabled();
  await page.screenshot({ path: join(output, 'preview-mobile.png') });
  assert((await viewer.boundingBox()).width <= 390);
  assert.equal(model.errors.length, 0);
  assert(model.requests.length > 0 && model.requests.every(({ keysSynthetic }) => keysSynthetic));
  const url = web.origin + '/?novel=' + book.manifest.id;
  const report = {
    passed: true,
    url,
    pin,
    syntheticModel: true,
    imageReceived: suppliedImage,
    figureSelectedAndSaved: 'realistic-adult-female',
    poseRestoredFromBookBackup: true,
    samplePrompts: [first, followup, compare],
  };
  await writeFile(join(output, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  await browser.close();
  browser = null;
  if (serve) {
    serving = true;
    await new Promise((done) => {
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
  }
} catch (error) {
  console.error('隔离验收失败阶段', stage, error.message);
  if (model.errors.length) console.error('本机模拟模型', model.errors.map((item) => String(item)).slice(-2));
  if (page && !page.isClosed())
    await page.screenshot({ path: join(output, 'failure.png'), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await web?.close();
  await app?.shutdown.shutdown(0);
  await model.close();
  app?.storage.close();
  if (!serving && fixtureStateFlag === -1) {
    assert.equal(dirname(state), scope);
    await rm(state, { recursive: true, force: true });
  }
}

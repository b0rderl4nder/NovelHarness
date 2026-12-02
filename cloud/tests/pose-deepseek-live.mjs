// Explicit owner-approved live acceptance. No live requests run in the ordinary test suite.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { makeBookBundle } from '../pages/public/novel-assets/bundle.mjs';
import { poseScene } from '../pages/public/novel-assets/pose-rig.mjs';
import { privateDirectory } from '../scripts/private-directory.mjs';
import { verificationTransport } from '../scripts/verification-transport.mjs';
import { loadDeploymentConfig } from '../selfhost/config.mjs';

const upstream = 'https://api.deepseek.com/anthropic/v1/messages';
const model = 'deepseek-flash';
const limit = 10;
const maxTokens = 1200;
const fixtureKey = 'fixture-only-no-real-provider-key';
const { parse } = createRequire(new URL('../tools/package.json', import.meta.url))('yaml');
const prompts = {
  pose: '半身像：侧身半回眸',
  image:
    '只看我这次附上的截图。说出画面取景到身体的什么位置、躯干和脸分别朝向哪里，以及哪一边肩膀更靠镜头。看不清的地方请直说。不要调用工具，不要修改姿势。',
  patch:
    '在刚才的姿势上只让角色自己的右腕轻轻上翘一点。请只调整右腕，肩膀、其余关节、身体朝向和取景都保持原样。',
};
const phases = { pose: 4, image: 2, patch: 4 };
const textOf = (message) =>
  typeof message?.content === 'string'
    ? message.content
    : (message?.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
const lastUser = (messages) =>
  messages.findLast((message) => message.role === 'user' && textOf(message).trim());

function offlineReply(res, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  for (const event of [
    {
      type: 'message_start',
      message: {
        id: 'msg_pose_test_local',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 0 },
    },
    { type: 'message_stop' },
  ])
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  res.end();
}

function poseAngles(pose) {
  const { joints } = poseScene(pose);
  const degrees = (frame) => Math.round((Math.atan2(frame.matrix[0][2], frame.matrix[2][2]) * 180) / Math.PI);
  const torsoYaw = degrees(joints.chest);
  const faceYaw = degrees(joints.head);
  return {
    framing: pose.framing ?? 'full',
    torsoYaw,
    faceYaw,
    headVsTorso: Math.abs(((faceYaw - torsoYaw + 540) % 360) - 180),
  };
}

async function main() {
  if (!process.argv.includes('--owner-requested'))
    throw new Error('Explicit owner approval is required. Pass --owner-requested for the approved test.');
  const output = resolve(process.env.NOVEL_POSE_LIVE_OUTPUT ?? 'test-results/pose-deepseek-live');
  const credentialFile = resolve(
    process.env.NOVEL_POSE_CREDENTIAL_FILE ??
      '../local-host/official-runtime/data/official-validation/integration/formal-promotion/home/.credentials.yaml',
  );
  // The test artifacts may move. The paid ledger stays under a fixed path in the main checkout.
  const budget = resolve('../pose-deepseek-live-budget');
  const book = await makeBookBundle(null, { title: '姿势适配 · 独立实测', seed: '纯合成姿势验收样例。' });
  await privateDirectory(output);
  await privateDirectory(budget);
  const ledgerPath = join(budget, 'ledger.json');
  const lockPath = join(budget, 'running.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  let ledger, transport, gate, app, web, browser, page, state, scope;
  let report = { transport: 'actual-dsh-loopback-to-deepseek-anthropic', model, prompts, checks: {} };
  let phase,
    blocked = false,
    lastStatus,
    reservation = Promise.resolve();
  async function persist() {
    const temporary = ledgerPath + '.pending';
    await writeFile(temporary, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
    for (let index = 0; ; index++) {
      try {
        await rename(temporary, ledgerPath);
        return;
      } catch (error) {
        if (index === 5 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await delay(120);
      }
    }
  }
  function serial(operation) {
    const job = reservation.then(operation);
    reservation = job.catch(() => {});
    return job;
  }

  try {
    ledger = { limit, createdAt: new Date().toISOString(), attempts: [] };
    try {
      ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
      assert.equal(ledger.limit, limit);
      assert(Array.isArray(ledger.attempts) && ledger.attempts.length <= limit);
      if (ledger.attempts.length && !process.argv.includes('--continue-budget'))
        throw new Error(
          'A paid run was already attempted. No automatic replay. Explicitly use --continue-budget to spend the remainder.',
        );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await persist();
    }
    assert(ledger.attempts.length < limit, 'The ten-call budget is exhausted.');
    const from = ledger.attempts.length;
    let apiKey;
    try {
      apiKey = parse(await readFile(credentialFile, 'utf8')).refs?.DEEPSEEK_API_KEY;
    } catch {
      throw new Error('Existing DeepSeek credential could not be loaded.');
    }
    assert(
      typeof apiKey === 'string' && apiKey.length >= 16 && !/[\r\n]/.test(apiKey),
      'Existing credential unavailable.',
    );
    transport = await verificationTransport();
    const { runtimeDirectory } = await loadDeploymentConfig();
    const load = (file) => import(pathToFileURL(join(runtimeDirectory, file)));
    assert(JSON.parse(await readFile(join(runtimeDirectory, '.anonymous-host.json'), 'utf8')).prepared);
    process.chdir(runtimeDirectory);
    scope = resolve('data/official-validation/integration');
    state = await mkdtemp(join(scope, 'pose-live-'));
    const [
      { startOfficialNovel },
      { startNovelWeb },
      { createEmptyNovelStorage },
      { bootstrapBook },
      { runPoseTool },
    ] = await Promise.all([
      load('cloud/official/novel/runtime.mjs'),
      load('cloud/official/novel/web.mjs'),
      load('cloud/official/novel/storage.mjs'),
      load('data/official-validation/integration/baseline/worker/book-catalog.mjs'),
      load('data/official-validation/integration/baseline/worker/pose-tools.mjs'),
    ]);
    const inspect = () =>
      runPoseTool(app.storage.fs, app.storage.db, book.manifest.id, { action: 'inspect' });
    gate = createServer(async (req, res) => {
      let attempt;
      let controller;
      let selected;
      try {
        // Refusing uploads on the loopback provider makes the installed adapter use inline image blocks.
        if (req.method !== 'POST' || req.url !== '/v1/messages' || req.headers['x-api-key'] !== fixtureKey) {
          res.writeHead(404).end();
          return;
        }
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 10 * 1024 * 1024) throw new Error('Request body limit exceeded.');
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks));
        if (!Array.isArray(body.messages) || !body.stream) throw new Error('Unexpected model stream.');
        if (!(body.tools ?? []).some(({ name }) => name === 'novel_pose')) {
          offlineReply(res, '姿势适配实测');
          return;
        }
        const message = lastUser(body.messages);
        const userText = textOf(message);
        selected = phase;
        if (!selected || !userText.includes(prompts[selected.name]))
          throw new Error('Only the three synthetic test turns may be forwarded.');
        const images = Array.isArray(message?.content)
          ? message.content.filter(
              (block) => block.type === 'image' && block.source?.type === 'base64' && block.source.data,
            )
          : [];
        const externalImage = body.messages.some(
          (item) =>
            Array.isArray(item.content) &&
            item.content.some((block) => block.type === 'image' && block.source?.type !== 'base64'),
        );
        if (externalImage || (selected.name === 'image' && !images.length)) {
          selected.compatibilityError = 'The original composer did not provide inline screenshot data.';
          selected.ended = true;
          throw new Error('Missing inline image.');
        }
        // The ledger reserves a slot durably before any upstream fetch, including failed/aborted attempts.
        await serial(async () => {
          if (blocked || selected !== phase || selected.ended) return;
          if (ledger.attempts.length >= limit || selected.attempts.length >= selected.limit) return;
          const row = {
            number: ledger.attempts.length + 1,
            phase: selected.name,
            imageBlocks: images.length,
            tokensCap: maxTokens,
            reservedAt: new Date().toISOString(),
            status: 'reserved',
          };
          selected.attempts.push(row);
          ledger.attempts.push(row);
          await persist();
          attempt = row;
        });
        if (!attempt) {
          selected.bounded = true;
          selected.ended = true;
          offlineReply(res, '本次验收已达到调用限制。');
          return;
        }
        console.log(
          JSON.stringify({ phase: selected.name, attempt: attempt.number, imageBlocks: images.length }),
        );
        body.model = model;
        body.max_tokens = maxTokens;
        body.thinking = { type: 'disabled' };
        body.tools = body.tools.filter((tool) => !tool.type || tool.type === 'custom');
        for (const tool of body.tools) {
          if (tool.type === 'custom') delete tool.type;
        }
        controller = new AbortController();
        res.once('close', () => controller.abort());
        const response = await transport.request(upstream, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
        });
        attempt.httpStatus = response.status;
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('provider-rejected');
        }
        const decoder = new TextDecoder();
        let rest = '',
          total = 0,
          answer = '',
          terminal = false;
        const blocks = [];
        const usage = {};
        const tools = new Set();
        function line(value) {
          if (!value.startsWith('data:')) return;
          let event;
          try {
            event = JSON.parse(value.slice(5));
          } catch {
            return;
          }
          if (event.type === 'message_start') Object.assign(usage, event.message?.usage);
          if (event.type === 'message_delta') {
            attempt.stopReason = event.delta?.stop_reason;
            Object.assign(usage, event.usage);
          }
          if (event.content_block?.type === 'tool_use') tools.add(event.content_block.name);
          if (event.delta?.type === 'text_delta') answer += event.delta.text;
          if (event.type === 'message_stop') terminal = true;
        }
        // The test relay preserves the provider's SSE frames. Stop reading at a
        // complete message so a later proxy socket close cannot discard a paid result.
        for await (const chunk of response.body) {
          total += chunk.byteLength;
          if (total > 1024 * 1024) throw new Error('provider-size');
          blocks.push(chunk);
          rest += decoder.decode(chunk, { stream: true });
          let next;
          while ((next = rest.indexOf('\n')) !== -1) {
            line(rest.slice(0, next));
            rest = rest.slice(next + 1);
          }
          if (terminal) break;
        }
        line(rest + decoder.decode());
        if (!terminal) throw new Error('provider-stream-incomplete');
        attempt.status = 'finished';
        attempt.usage = usage;
        attempt.functions = [...tools];
        await serial(persist);
        selected.answer = (selected.answer + '\n' + answer).trim();
        if (attempt.stopReason !== 'tool_use') selected.ended = true;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'content-length': total });
        res.end(Buffer.concat(blocks, total));
      } catch (error) {
        if (attempt) {
          blocked = true; // Stop provider-triggered retry loops on transport/HTTP failure.
          lastStatus = attempt.httpStatus;
          attempt.status = 'failed-counted';
          attempt.error = [error.code, error.cause?.code, error.name].filter(Boolean).join(' / ');
          if (['provider-stream-incomplete', 'provider-size', 'provider-rejected'].includes(error.message))
            attempt.error = error.message;
          if (selected) selected.ended = true;
          await serial(persist).catch(() => {});
        }
        if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Bounded pose acceptance stopped.' },
          }),
        );
      }
    });
    await new Promise((done, reject) => {
      gate.once('error', reject);
      gate.listen(0, '127.0.0.1', done);
    });
    const home = join(state, 'home'),
      sqlite = join(state, 'main.sqlite');
    await createEmptyNovelStorage(sqlite, { dataRoot: state });
    app = await startOfficialNovel({
      home,
      sqlite,
      fixtureEndpoint: 'http://127.0.0.1:' + gate.address().port,
    });
    bootstrapBook(app.storage.fs, app.storage.db, book.manifest.id, book);
    const ownerKey = 'fixture-only-pose-live-owner-key';
    const pin = '415825';
    web = await startNovelWeb(app, { ownerKey, home });
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : {}),
      args: [
        '--disable-background-networking',
        '--disable-extensions',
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
    await page.goto(web.origin + '/?novel=' + book.manifest.id, { waitUntil: 'commit' });
    await page.locator('.novel-manuscript').waitFor();
    const composer = page.locator('.novel-author-input [contenteditable="true"]:not(.cm-content)');
    if (!(await composer.isVisible()))
      await page.getByRole('button', { name: '创作助手', exact: true }).click();

    async function send(name, { prepared = false } = {}) {
      phase = { name, limit: phases[name], attempts: [], answer: '', ended: false };
      if (!prepared) await composer.fill(prompts[name]);
      await composer.press('Enter');
      const deadline = Date.now() + 120000;
      while (!phase.ended && Date.now() < deadline) await delay(350);
      report.checks[name] = {
        requests: phase.attempts.map(({ number }) => number),
        ended: phase.ended,
        bounded: !!phase.bounded,
        answer: phase.answer,
      };
      if (blocked)
        throw new Error('DeepSeek request failed' + (lastStatus ? ' (HTTP ' + lastStatus + ')' : '') + '.');
      if (!phase.ended) throw new Error('The ' + name + ' turn did not complete in time.');
      if (phase.compatibilityError) throw new Error(phase.compatibilityError);
      if (phase.answer && !phase.bounded) {
        const ending = phase.answer.split('\n').filter(Boolean).at(-1)?.trim();
        if (ending)
          await page
            .getByText(ending.slice(0, 30), { exact: false })
            .last()
            .waitFor({ timeout: 3500 })
            .catch(() => {});
      }
    }

    await send('pose');
    const original = inspect();
    report.checks.pose.delivered = original.status === 'pose-ready';
    assert(report.checks.pose.delivered, 'DeepSeek did not create a 3D pose in the browser conversation.');
    report.checks.pose.geometry = poseAngles(original.pose);
    const card = page
      .getByRole('region', { name: '助手摆好的姿势' })
      .filter({ hasText: original.pose.label })
      .last();
    await composer.fill(prompts.image);
    await card.getByRole('button', { name: '查看 3D 姿势' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: '下载截图' })).toBeEnabled();
    await page.screenshot({ path: join(output, 'live-pose-preview.png') });
    const download = page.waitForEvent('download');
    await dialog.getByRole('button', { name: '下载截图' }).click();
    const imagePath = join(output, 'live-pose.png');
    await (await download).saveAs(imagePath);
    const png = await readFile(imagePath);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    report.checks.capture = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    // The camera change is outside the chat history, so the image reply cannot rely on the text-only pose.
    await dialog.getByRole('button', { name: '背面' }).click();
    const visionCapture = page.waitForEvent('download');
    await dialog.getByRole('button', { name: '下载截图' }).click();
    await (await visionCapture).saveAs(join(output, 'live-pose-vision-input.png'));
    await dialog.getByRole('button', { name: '截图加入对话' }).click();
    await expect(dialog).toBeHidden();
    await expect(composer).toHaveText(prompts.image);
    await expect(page.locator('.novel-author-input img[src^="blob:"]')).toHaveCount(1);
    await send('image', { prepared: true });
    report.checks.image.cameraPreset = 'back';
    report.checks.image.received = phase.attempts.some(
      ({ imageBlocks, status }) => imageBlocks > 0 && status === 'finished',
    );
    assert(
      report.checks.image.received && phase.answer,
      'DeepSeek did not answer using the browser screenshot.',
    );
    if (ledger.attempts.length < limit) {
      await send('patch');
      const adjusted = inspect();
      const changedJoints = Object.keys(original.pose.joints).filter(
        (name) => JSON.stringify(original.pose.joints[name]) !== JSON.stringify(adjusted.pose.joints[name]),
      );
      report.checks.patch.changedJoints = changedJoints;
      report.checks.patch.preserved =
        changedJoints.length === 1 &&
        changedJoints[0] === 'rightWrist' &&
        adjusted.pose.rootYaw === original.pose.rootYaw &&
        adjusted.pose.framing === original.pose.framing &&
        JSON.stringify(adjusted.pose.root) === JSON.stringify(original.pose.root);
      report.checks.patch.rightWristBefore = original.pose.joints.rightWrist;
      report.checks.patch.rightWristAfter = adjusted.pose.joints.rightWrist;
      if (adjusted.revision !== original.revision) {
        const newCard = page.getByRole('region', { name: '助手摆好的姿势' }).last();
        await newCard.getByRole('button', { name: '查看 3D 姿势' }).click();
        await expect(page.getByRole('dialog').getByRole('button', { name: '下载截图' })).toBeEnabled();
        await page.screenshot({ path: join(output, 'live-pose-adjusted.png') });
      }
    }
    report.passed =
      report.checks.pose.geometry.framing === 'waist-up' &&
      Math.abs(report.checks.pose.geometry.torsoYaw) >= 30 &&
      report.checks.pose.geometry.headVsTorso >= 15 &&
      report.checks.image.received &&
      report.checks.patch?.preserved === true;
    report.attemptedThisRun = ledger.attempts.length - from;
  } catch (error) {
    report.failedStage = phase?.name ?? 'startup';
    report.error = error.message.slice(0, 240);
    process.exitCode = 1;
    if (page && !page.isClosed())
      await page.screenshot({ path: join(output, 'live-failure.png'), timeout: 3000 }).catch(() => {});
  } finally {
    report.attempts = ledger?.attempts ?? [];
    report.used = report.attempts.length;
    report.limit = limit;
    try {
      await writeFile(join(output, 'live-report.json'), JSON.stringify(report, null, 2) + '\n', {
        mode: 0o600,
      });
      await browser?.close();
      await web?.close();
      await app?.shutdown.shutdown(0);
      gate?.closeAllConnections();
      if (gate?.listening) await new Promise((done) => gate.close(done));
      await transport?.close();
      app?.storage.close();
      if (state) {
        assert.equal(dirname(state), scope);
        await rm(state, { recursive: true, force: true }).catch((error) => {
          if (!['EPERM', 'EBUSY'].includes(error.code)) throw error;
        });
      }
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
    console.log(
      JSON.stringify({
        passed: report.passed ?? false,
        used: report.used,
        output,
        ...(report.failedStage ? { failedStage: report.failedStage, error: report.error } : {}),
      }),
    );
  }
}

await main();

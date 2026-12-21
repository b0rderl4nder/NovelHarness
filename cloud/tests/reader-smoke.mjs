// Built DSH runtime + local provider + temporary novel. Does not load user credentials.
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { startModelFixture } from './fixtures/model-server.mjs';
const runtime = resolve(process.env.NOVEL_RUNTIME_DIR ?? 'data/anonymous-runtime');
if (process.argv[2] !== '--child') process.chdir(runtime);
const load = (file) => import(pathToFileURL(resolve(file)));
assert.equal(JSON.parse(await readFile('.anonymous-host.json', 'utf8')).prepared, true);
const scope = resolve('data/official-validation/integration');
// Native libraries extracted under HOME are locked on Windows until the host exits.
if (process.argv[2] !== '--child') {
  const id = randomBytes(32).toString('hex');
  const dir = join(scope, 'reader-test-' + id);
  await mkdir(dir);
  try {
    const result = spawnSync(
      process.execPath,
      ['--max-old-space-size=192', fileURLToPath(import.meta.url), '--child', id],
      { windowsHide: true, stdio: 'inherit', timeout: 60000 },
    );
    assert.equal(result.status, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
} else {
  assert.match(process.argv[3], /^[0-9a-f]{64}$/);
  const tmp = join(scope, 'reader-test-' + process.argv[3]);
  const home = join(tmp, 'home'),
    sqlite = join(tmp, 'main.sqlite');
  let app, web, model;
  try {
    await mkdir(home);
    const { createEmptyNovelStorage } = await load('cloud/official/novel/storage.mjs');
    await createEmptyNovelStorage(sqlite, { dataRoot: tmp });
    const { startOfficialNovel } = await load('cloud/official/novel/runtime.mjs');
    const { startNovelWeb } = await load('cloud/official/novel/web.mjs');
    model = await startModelFixture();
    app = await startOfficialNovel({ home, sqlite, fixtureEndpoint: model.url });
    const { makeBookBundle } = await load('cloud/pages/public/novel-assets/bundle.mjs');
    const { bootstrapBook } = await load(join(scope, 'baseline/worker/book-catalog.mjs'));
    const { makeDocumentService } = await load(join(scope, 'baseline/worker/novel-documents.mjs'));
    const bundle = await makeBookBundle(null, { title: '书友讨论测试', seed: '雨中的信' });
    const book = bundle.manifest.id;
    bootstrapBook(app.storage.fs, app.storage.db, book, bundle);
    const svc = makeDocumentService(app.storage.fs, app.storage.db, book);
    for (const i of [1, 2, 3])
      svc.run({
        kind: 'save',
        path: 'chapters/' + i + '.md',
        text: '# 第' + i + '章\n\n雨中的信' + i,
        expectedHash: null,
      });
    const path = 'chapters/2.md',
      hash = svc.run({ kind: 'read', path }).hash;
    const ownerKey = 'fixture-only-' + randomBytes(24).toString('hex');
    web = await startNovelWeb(app, { home, ownerKey });
    const origin = web.origin,
      post = (path, body, extra = {}) =>
        fetch(origin + path, {
          method: 'POST',
          redirect: 'manual',
          headers: { origin, 'content-type': 'application/json', ...extra },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(18000),
        });
    const endpoint = '/api/novels/' + book + '/reader-discussion';
    const body = { path, hash, question: '你更关心谁？', history: [] };
    const denied = await post(endpoint, body, { 'x-novel-reader': 'discuss' });
    assert([401, 403].includes(denied.status));
    const auth = await post('/api/auth/recover', { accessKey: ownerKey, newPin: '4826', confirmPin: '4826' });
    assert.equal(auth.status, 200);
    const cookie = auth.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const send = async (payload) => {
      const res = await post(endpoint, payload, { cookie, 'x-novel-reader': 'discuss' });
      const raw = await res.text();
      assert.equal(res.status, 200, raw.slice(0, 200));
      assert.match(raw, /钟楼来信/);
      assert.match(raw, /"done":true/);
      return JSON.parse(raw.split('\n')[0]).scope;
    };
    const seen = await send(body);
    assert.equal(seen.count, 2);
    await send({
      ...body,
      version: seen.version,
      history: [{ question: body.question, answer: '钟楼来信' }],
      question: '接着聊',
    });
    assert.equal(svc.run({ kind: 'read', path }).hash, hash);
    assert.equal(model.requests.length, 2);
    assert(model.requests.every((r) => r.keysSynthetic && !r.tools.length));
    console.log(
      'Reader discussion passed: authenticated, two DSH requests, no tools, no manuscript changes.',
    );
  } finally {
    await web?.close();
    await app?.shutdown.shutdown(0);
    app?.storage.close();
    await model?.close();
  }
}

// Requires an isolated, already installed QA instance. The test account has no provider key.
import { chromium } from 'playwright';
import { randomBytes } from 'node:crypto';
import { makeBookBundle } from '../cloud/pages/public/novel-assets/bundle.mjs';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const debug = Number(process.env.NH_QA_PORT);
if (!debug || process.env.NH_EMPTY_TEST_INSTALL !== 'yes')
  throw Error('Requires a disposable WebView2 profile.');
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + debug, { timeout: 12000 });
const page = browser
  .contexts()[0]
  .pages()
  .find((p) => p.url().startsWith('http://127.0.0.1:3230/'));
const credentials = {
  login: 'test-' + randomBytes(6).toString('hex'),
  password: randomBytes(16).toString('hex'),
};
const shot = async (name) => {
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/desktop-' + name + '.png' });
};
const button = (name) => page.getByRole('button', { name, exact: true });
const status = () => page.evaluate(async () => await (await fetch('/_account/status')).json());
const api = (path, body) =>
  page.evaluate(
    async ({ path, body }) => {
      const r = await fetch(
        path,
        body
          ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : {},
      );
      return { status: r.status, result: await r.json() };
    },
    { path, body },
  );
async function newLogin() {
  await page.locator('form [name=login]').fill(credentials.login);
  await page.locator('form [name=password]').fill(credentials.password);
  const t = Date.now();
  await page.locator('form button').click();
  await page.getByRole('searchbox', { name: '搜索小说' }).waitFor({ state: 'attached', timeout: 40000 });
  console.log('Login to library ms', Date.now() - t);
}
try {
  assert((await status()).setup);
  await shot('login');
  await newLogin();
  await button('继续').click({ timeout: 8000 });
  await button('设置').click();
  await button('账号与连接').click();
  await page.locator('.nh-connections').waitFor();
  assert((await status()).manage);
  await button('开启局域网').waitFor();
  await shot('settings');
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: '账号与连接设置' }).click();
  await button('开启局域网').waitFor();
  await page.keyboard.press('Escape');
  const bundle = await makeBookBundle(null, { title: '夜航', seed: '只为安装包验收而创建' });
  assert.equal((await api('/api/novels/' + bundle.manifest.id + '/bootstrap', bundle)).status, 200);
  assert.equal((await api('/api/novels')).result.books.length, 1);
  const ip = process.env.NH_QA_LAN;
  if (ip) {
    assert((await status()).interfaces.includes(ip));
    const { status: code, result } = await api('/_account/network', { kind: 'lan', value: ip });
    assert.equal(code, 200);
    try {
      const { request } = await import('node:https');
      function send(path, body, cookie = '') {
        return new Promise((ok, no) => {
          const req = request(
            result.lan + path,
            {
              agent: false,
              method: body ? 'POST' : 'GET',
              rejectUnauthorized: false,
              timeout: 8000,
              headers: { origin: result.lan, 'content-type': 'application/json', cookie },
            },
            (res) => {
              let data = '';
              res.on('data', (x) => (data += x));
              res.on('end', () =>
                ok({
                  status: res.statusCode,
                  cookie: res.headers['set-cookie']?.[0].split(';')[0],
                  data: JSON.parse(data),
                }),
              );
            },
          );
          req.on('error', no);
          req.on('socket', (s) =>
            s.once('secureConnect', () => {
              if (s.getPeerCertificate().fingerprint256 !== result.fingerprint)
                return req.destroy(Error('Certificate changed'));
              req.end(body ? JSON.stringify(body) : undefined);
            }),
          );
        });
      }
      assert.equal((await send('/api/novels')).status, 401);
      const mobile = await send('/_account/login', credentials);
      assert.equal(mobile.status, 200);
      assert.equal((await send('/api/novels', null, mobile.cookie)).data.books[0].id, bundle.manifest.id);
      assert.equal((await send('/_account/status', null, mobile.cookie)).data.manage, false);
      assert.equal(
        (await send('/_account/network', { kind: 'public', value: 'quick' }, mobile.cookie)).status,
        403,
      );
      console.log('TLS LAN account, shared library and local-only administration passed');
    } finally {
      await api('/_account/network', { kind: 'lan', value: '' });
    }
  }
  const reload = Date.now();
  await page.reload();
  await page.getByRole('button', { name: '进入创作', exact: true }).first().click({ timeout: 20000 });
  await page.locator('.novel-manuscript').waitFor();
  console.log('Reload to editor ms', Date.now() - reload);
  await button('创作助手').click();
  await button('书友共讨').click();
  await page.getByText('从正文开始聊', { exact: true }).waitFor();
  await shot('workspace');
  console.log('Native install passed');
} finally {
  await browser.close();
}

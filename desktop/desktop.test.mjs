import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { startSelfHostedServer } from '../cloud/selfhost/server.mjs';
import { createAccounts } from './accounts.mjs';
import { desktopNetwork } from './network.mjs';
import { makeBookBundle } from '../cloud/pages/public/novel-assets/bundle.mjs';

test('one identity per library across sessions, sockets, logout, owner controls and restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nh-login-'));
  const proof = randomBytes(32).toString('hex');
  let service;
  const start = async () => {
    service = await startSelfHostedServer({
      port: 0,
      runtime: resolve(process.env.NOVEL_RUNTIME_DIR || 'data/anonymous-runtime'),
      accounts: createAccounts(root, desktopNetwork(root), proof),
      dataDirectory: join(root, 'store'),
    });
  };
  const login = { login: 'test-owner', password: randomBytes(16).toString('hex') },
    member = { login: 'test-member', password: randomBytes(16).toString('hex') };
  function http(path, body, cookie = '', headers = {}) {
    return fetch(service.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, origin: service.origin, 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  const session = async (account, setup = false) => {
    const res = await http(
      '/_account/' + (setup ? 'setup' : 'login'),
      account,
      '',
      setup ? { 'x-nh-desktop': proof } : {},
    );
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };
  try {
    await start();
    assert.equal((await http('/api/novels')).status, 401);
    const upgrade = await new Promise((ok, no) => {
      const req = request(
        service.origin + '/socket',
        { headers: { Connection: 'Upgrade', Upgrade: 'websocket', origin: service.origin } },
        (res) => {
          res.resume();
          ok(res.statusCode);
        },
      );
      req.on('upgrade', (_, socket) => {
        socket.destroy();
        no(Error('Anonymous upgrade allowed'));
      });
      req.on('error', no);
      req.end();
    });
    assert.equal(upgrade, 403);
    assert.equal((await http('/_account/setup', login)).status, 403);
    const one = await session(login, true),
      two = await session(login);
    assert.notEqual(one, two);
    assert.equal((await http('/_account/create', member, one)).status, 201);
    const three = await session(member);
    assert.equal((await http('/_account/create', member, three)).status, 403);
    assert.equal((await http('/_account/network', { kind: 'public', value: 'quick' }, three)).status, 403);
    assert.equal((await http('/api/novels', null, three, { origin: 'https://invalid.example' })).status, 403);
    assert.equal((await http('/api/novels', null, one + '; ' + three)).status, 401);
    const api = (path, body, cookie) => http('/api/novels' + path, body, cookie);
    const bundle = await makeBookBundle(null, { title: '独立空间测试', seed: '雨' });
    const created = await api('/' + bundle.manifest.id + '/bootstrap', bundle, one);
    assert.ok(created.ok, 'create book ' + created.status);
    const read = async (cookie) => (await (await api('', null, cookie)).json()).books;
    const books = await read(two);
    assert.equal(books.length, 1);
    assert.equal((await read(three)).length, 0);
    assert.ok(!(await api('/' + books[0].id + '/documents', null, three)).ok);
    assert.equal((await http('/_account/logout', {}, one)).status, 200);
    assert.equal((await api('', null, one)).status, 401);
    assert.equal((await read(two))[0].id, books[0].id);
    await service.close();
    service = null;
    await start();
    assert.equal((await read(await session(login)))[0].id, books[0].id);
    assert.equal((await read(await session(member))).length, 0);
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
test('temporary public URLs expire, never persist, and close cleanly on provisioning failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nh-connections-'));
  let disconnect,
    closed = 0;
  const network = desktopNetwork(root, {
    proxyPort: 0,
    quick: (_, stop) => {
      disconnect = stop;
      return {
        ready:
          closed === 0 ? Promise.resolve('https://qa.example') : Promise.reject(new Error('rate limited')),
        close() {
          closed++;
        },
      };
    },
  });
  try {
    await network.start({});
    await assert.rejects(network.configure({ kind: 'public', value: 'http://example.org' }));
    await network.configure({ kind: 'public', value: 'quick' });
    assert.equal(network.status().public, 'https://qa.example');
    const other = desktopNetwork(root);
    await other.start({});
    assert.equal(other.status().public, undefined);
    disconnect();
    assert.equal(network.status().public, undefined);
    assert.equal(closed, 1);
    await assert.rejects(network.configure({ kind: 'public', value: 'quick' }));
    assert.equal(closed, 2);
    await network.configure({ kind: 'public', value: 'https://example.org' });
    assert.equal(network.status().temporary, false);
    await network.configure({ kind: 'public', value: '' });
    assert.equal(network.status().public, undefined);
  } finally {
    network.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

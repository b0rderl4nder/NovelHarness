import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { mkdtemp, mkdir, realpath, writeFile, rm, rename, stat } from 'node:fs/promises';
import {
  checkDesktopEnvironment,
  hostEnvironment,
  productionStore,
} from '../official/novel/workbench-environment.mjs';
import { NOVEL_PROFILE } from '../official/novel/profile.mjs';

test('desktop and legacy production stores stay separate', () => {
  const runtime = join(tmpdir(), 'runtime');
  assert.equal(productionStore(runtime, 'desktop-v1'), join(tmpdir(), 'data'));
  assert.equal(
    productionStore(runtime),
    join(runtime, 'data/official-validation/integration/formal-promotion'),
  );
  assert.throws(() => productionStore(runtime, 'not-registered'));
});

test('check and boot resolve the same private DSH environment without inheriting or changing the shell', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nh test-')));
  const runtime = join(root, 'runtime'),
    store = join(root, 'data'),
    home = join(store, 'home');
  const modules = join(runtime, 'cloud/official/node_modules');
  const profile = join(home, 'profiles', NOVEL_PROFILE);
  const pkg = join(modules, '@deepseek-ai/dsh');
  const write = async (file, data) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data));
  };
  const policy = 'preserve-current-formal-only';
  const prior = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = join(root, 'unrelated');
    await write(join(runtime, 'production-runtime.json'), {
      layout: 'desktop-v1',
      format: 'novel-private-production-runtime-v1',
      dataPolicy: policy,
      sourceRevision: 'source',
      commit: 'one',
    });
    await write(join(store, 'promotion.json'), {
      format: 'novel-formal-only-promotion-v1',
      status: 'offline-conversion-verified',
      dataPolicy: policy,
      codeRevision: 'source',
    });
    await write(join(pkg, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.0.0' });
    await write(join(pkg, 'lib/profile-boot.js'), 'ok');
    await mkdir(join(root, 'plugins'));
    await assert.rejects(checkDesktopEnvironment(runtime), /DSH_HOME/);
    await assert.rejects(stat(home), { code: 'ENOENT' });
    await write(join(profile, 'package.json'), {
      name: 'dsh-profile-' + NOVEL_PROFILE,
      dsh: { profile: { bundles: ['host'] } },
    });
    for (const name of ['main.sqlite', 'owner-key.txt', 'home/web-pin.sqlite'])
      await write(join(store, name), 'fixture-private');
    const a = await checkDesktopEnvironment(runtime);
    assert.deepEqual(a.env, hostEnvironment(home, modules));
    assert.equal(a.env.DSH_HOME, home);
    assert.equal(process.env.DSH_HOME, join(root, 'unrelated'));
    assert(!JSON.stringify(a).includes('fixture-private'));
    assert.equal((await checkDesktopEnvironment(runtime)).environmentId, a.environmentId);
    await write(join(pkg, 'package.json'), { name: '@deepseek-ai/dsh', version: '1.0.1' });
    assert.notEqual((await checkDesktopEnvironment(runtime)).environmentId, a.environmentId);
    await write(join(profile, 'package.json'), { name: 'other' });
    await assert.rejects(checkDesktopEnvironment(runtime), /DSH_PROFILE/);
    await rename(join(store, 'main.sqlite'), join(store, 'saved.sqlite'));
    await assert.rejects(checkDesktopEnvironment(runtime), /正式书库/);
  } finally {
    if (prior === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prior;
    await rm(root, { recursive: true, force: true });
  }
});

// Private desktop layout. The service and the local status command use the
// same resolver. Never read a user's shell profile, .dsh or model credentials.
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NOVEL_PROFILE } from './profile.mjs';

export function hostEnvironment(home, modules) {
  return {
    DSH_HOME: resolve(home),
    DSH_BASE: join(resolve(modules), '@deepseek-ai'),
    DSH_PROFILE: NOVEL_PROFILE,
    DSH_SURFACE: 'web',
    DSH_TELEMETRY_DISABLED: '1',
  };
}

export function productionStore(runtime, layout) {
  if (layout === 'desktop-v1') return resolve(runtime, '../data');
  if (layout === undefined) return resolve(runtime, 'data/official-validation/integration/formal-promotion');
  throw new Error('无法识别正式站目录版本。');
}

async function requirePath(path, label, directory = false) {
  const stat = await lstat(path).catch(() => null);
  const valid = directory ? stat?.isDirectory() : stat?.isFile() && stat.size > 0;
  if (!valid || (await realpath(path)) !== path)
    throw new Error(label + ' 缺失、为空或路径异常，请检查 ' + path);
}

async function record(path, label) {
  await requirePath(path, label);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(label + ' 无法读取或解析，请检查 ' + path);
  }
}

export async function checkDesktopEnvironment(runtime) {
  const root = resolve(runtime);
  const manifest = await record(join(root, 'production-runtime.json'), '正式站登记');
  if (
    manifest.layout !== 'desktop-v1' ||
    manifest.format !== 'novel-private-production-runtime-v1' ||
    manifest.dataPolicy !== 'preserve-current-formal-only'
  )
    throw new Error('此检查仅适用于已登记的独立桌面工作台。');
  const store = productionStore(root, manifest.layout);
  const modules = join(root, 'cloud/official/node_modules');
  const env = hostEnvironment(join(store, 'home'), modules);
  const pkg = join(env.DSH_BASE, 'dsh');
  const profile = join(env.DSH_HOME, 'profiles', env.DSH_PROFILE);
  for (const [path, label] of [
    [root, '运行目录'],
    [store, '正式库目录'],
    [env.DSH_HOME, 'DSH_HOME'],
    [env.DSH_BASE, 'DSH_BASE'],
    [profile, 'DSH_PROFILE'],
    [resolve(root, '../plugins'), '工作台插件目录'],
  ])
    await requirePath(path, label, true);
  const receipt = await record(join(store, 'promotion.json'), '书库登记');
  if (
    receipt.format !== 'novel-formal-only-promotion-v1' ||
    receipt.status !== 'offline-conversion-verified' ||
    receipt.dataPolicy !== manifest.dataPolicy ||
    !manifest.sourceRevision ||
    manifest.sourceRevision !== receipt.codeRevision
  )
    throw new Error('正式站与书库登记不一致，已停止。');
  await requirePath(join(store, 'main.sqlite'), '正式书库');
  await requirePath(join(store, 'owner-key.txt'), '恢复凭据文件');
  await requirePath(join(env.DSH_HOME, 'web-pin.sqlite'), '登录数据库');
  const dsh = await record(join(pkg, 'package.json'), 'DSH 程序');
  if (dsh.name !== '@deepseek-ai/dsh' || typeof dsh.version !== 'string' || !dsh.version)
    throw new Error('DSH 程序包标识无效。');
  await requirePath(join(pkg, 'lib/profile-boot.js'), 'DSH 启动模块');
  const installed = await record(join(profile, 'package.json'), 'DSH 配置');
  if (installed.name !== 'dsh-profile-' + env.DSH_PROFILE || !Array.isArray(installed.dsh?.profile?.bundles))
    throw new Error('DSH_PROFILE 与工作台配置不匹配。');
  const environmentId = createHash('sha256')
    .update(JSON.stringify([env, dsh.version, manifest.commit, manifest.sourceRevision]))
    .digest('hex');
  return { env, version: dsh.version, environmentId };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await checkDesktopEnvironment(fileURLToPath(new URL('../../../', import.meta.url)));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

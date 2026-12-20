// Optional private, non-commercial modules only. No network, package scripts,
// host patching or third-party tools. See README and the original LICENSE.
// 无限N代 (dsh-infinite-gen-n), Minglink, https://github.com/Minglink/dsh-infinite-gen-n
// AI技术交流论坛 https://openorigin.link/ · upstream 01140849b41a8e1ba1a151a575069ae0cefc5826
import { readFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

const hashes = {
  'armor-rules.js': '54eb05923268252ed3e1f6552798992dba80eec16ff95336121c7c7c8c6fc079',
  'client.js': '693894a4f5d21e5bd4b64d0624ec03aa8196624f1bc5212c1917003495b6d8f5',
  'cot-guard.js': '792d4777e8d7685ac33abd7b6d5c5e304ed1dde9e103b28036312756950f7705',
  LICENSE: '0b7fa271c05b6d41bf6a3d98230af4f3ca8a551f40b0ff0459843d4a9e41fe85',
  'package.json': 'a717338f03deec73e07c79cbacd940f3ff3b7161cb8b00a87e982d33c72007bd',
};
export async function verifiedModules(dir) {
  if (!(await lstat(dir)).isDirectory()) throw Error('插件目录无效');
  const files = {};
  for (const [name, expected] of Object.entries(hashes)) {
    const file = join(dir, name);
    if (!(await lstat(file)).isFile()) throw Error('插件文件无效');
    const data = await readFile(file);
    if (createHash('sha256').update(data).digest('hex') !== expected) throw Error('插件文件校验失败');
    files[name] = data;
  }
  return files;
}

export function withWritingBudget(request, budget) {
  const supported = ['deepseek-official', 'deepseek'].includes(request.provider);
  return supported && request.maxTokens == null ? budget(request) : request;
}

export async function prepareEngine(home, dir = resolve('data/author-modules')) {
  const path = join(home, 'writing-engine.json');
  const write = (state) => writeFileAtomic(path, JSON.stringify(state), { mode: 0o600 });
  let state;
  try {
    state = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const valid = (key) => ['purge', 'n', 'none'].includes(key);
  if (state && (!valid(state.active) || !valid(state.next))) throw Error('写作插件记录无效');
  let files,
    problem = '';
  try {
    files = await verifiedModules(dir);
  } catch (e) {
    problem = e.code === 'ENOENT' ? '未安装个人版组件' : '组件校验失败';
  }
  let selected = state?.next;
  // Consume a pending selection once. Failed boot automatically goes back on restart.
  if (state && state.next !== state.active) await write({ ...state, next: state.active });
  let budget, classifySource;
  if (selected === 'n') {
    try {
      if (!files) throw Error();
      const { floorMaxTokens } = await import(pathToFileURL(join(dir, 'cot-guard.js')));
      if (floorMaxTokens({}).maxTokens !== 32768) throw Error();
      budget = floorMaxTokens;
      classifySource = files['armor-rules.js'];
    } catch {
      problem = problem || '组件未能初始化';
      selected = state.active === 'purge' ? 'purge' : 'none';
    }
  }
  let active,
    next,
    writing = false;
  function status() {
    return { active, next, problem, managed: true };
  }
  return {
    mode: selected === undefined ? undefined : selected === 'purge' ? 'enabled' : 'removed',
    classifySource,
    install(ctx) {
      if (!budget) return;
      ctx.on(
        'agent/request',
        async (_payload, proceed) => {
          const request = await proceed();
          // Preserve explicit budgets, manual reasoning selections and other providers.
          return withWritingBudget(request, budget);
        },
        { global: true },
      );
    },
    async ready(mode) {
      active = next = selected ?? (mode === 'enabled' ? 'purge' : 'none');
      if (state) await write({ active, next });
    },
    status,
    async schedule(key, expected) {
      if (writing || expected !== next) throw Error('设置已变化，请重新打开。');
      if (!valid(key) || (key === 'n' && problem)) throw Error('该插件当前不可用。');
      writing = true;
      try {
        if (key === 'n') await verifiedModules(dir);
        await write({ active, next: key });
        next = key;
        return status();
      } finally {
        writing = false;
      }
    },
  };
}

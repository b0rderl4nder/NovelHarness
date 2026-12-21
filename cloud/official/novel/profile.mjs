// Native DSH layering: generated host defaults are a bundle; the editable
// profile patch belongs to the operator and is never regenerated on startup.
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, lstat, symlink, unlink, readlink } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { parse, stringify } from 'yaml';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

// Previous lab-only generated profiles remain untouched for comparison. This
// stable profile has one writable user layer from its first boot onward.
export const NOVEL_PROFILE = 'novel-lab-persistent';
const hostBundle = 'novel-host-bundle';
async function json(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
async function linkPrivate(parent, name, target, remove = false, owned) {
  const path = join(parent, name);
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (stat) {
    assert(stat.isSymbolicLink(), 'Managed dependency path is not a private junction.');
    const raw = await readlink(path);
    let matches = false;
    try {
      matches = (await realpath(path)) === (await realpath(target));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!matches) {
      assert(owned && owned[name] === raw, 'Managed dependency target changed without ownership proof.');
      // A stopped, exclusively locked data store may move between immutable
      // installations. Rebind only the previously recorded managed junction.
      await unlink(path);
      if (!remove) await symlink(target, path, 'junction');
    } else if (remove) await unlink(path); // Never recurse into its target.
  } else if (!remove) await symlink(target, path, 'junction');
  if (owned) {
    if (remove) delete owned[name];
    else owned[name] = await readlink(path);
  }
}
function purgeRow(row) {
  return row?.id === 'dsh-purge' || row?.name === 'dsh-purge';
}
function stripPurge(rows) {
  return rows.flatMap((row) => {
    if (purgeRow(row)) return [];
    if (!row.insert) return [row];
    const insert = row.insert.filter((entry) => !purgeRow(entry));
    return insert.length ? [{ ...row, insert }] : [];
  });
}

export async function configureNovelProfile({ home, modules, requestedMode, dataRoot, desktop = false }) {
  const rel = relative(resolve(dataRoot ?? 'data/official-validation/integration'), resolve(home));
  assert(rel && !rel.startsWith('..') && !isAbsolute(rel));
  const profile = join(home, 'profiles', NOVEL_PROFILE),
    bundle = join(profile, 'host-bundle');
  await mkdir(bundle, { recursive: true });
  const manifestPath = join(profile, 'package.json');
  const existing = await json(manifestPath);
  const mode =
    requestedMode ??
    (existing ? (existing.dsh?.profile?.bundles?.includes('dsh-purge') ? 'enabled' : 'removed') : 'enabled');
  assert(['enabled', 'disabled', 'removed'].includes(mode));
  const patchPath = join(profile, 'cordis.patch.yml');
  let text;
  try {
    text = await readFile(patchPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Only explicit lifecycle operations change the plugin row. Normal startup
  // leaves the complete user patch byte-identical, including native UI edits.
  if (text === undefined || requestedMode !== undefined || !existing) {
    const rows = text === undefined ? [] : parse(text);
    assert(Array.isArray(rows), 'User profile patch must be a YAML sequence.');
    let next;
    if (mode === 'removed') {
      const saved = rows.flatMap((row) =>
        purgeRow(row) ? [row] : row.insert?.some(purgeRow) ? [{ insert: row.insert.filter(purgeRow) }] : [],
      );
      if (saved.length)
        await writeFileAtomic(join(profile, 'purge-removed.json'), JSON.stringify(saved), { mode: 0o600 });
      next = stripPurge(rows);
    } else {
      next = rows;
      let bodies = next.flatMap((row) => row.insert ?? []).filter(purgeRow);
      if (!bodies.length) {
        const saved = await json(join(profile, 'purge-removed.json'));
        if (saved) {
          assert(Array.isArray(saved), 'Saved plugin profile is invalid.');
          next.push(...saved);
          bodies = next.flatMap((row) => row.insert ?? []).filter(purgeRow);
        }
      }
      if (!bodies.length) {
        next.push({
          insert: [
            {
              id: 'dsh-purge',
              name: 'dsh-purge',
              inject: ['systemPrompt', 'tools'],
              config: { enabled: mode === 'enabled', autoApplyOnStart: false, autoUpdateOnStart: false },
            },
          ],
        });
      } else for (const body of bodies) body.config = { ...body.config, enabled: mode === 'enabled' };
      for (const row of next.filter(purgeRow)) row.config = { ...row.config, enabled: mode === 'enabled' };
    }
    const updated = stringify(next);
    if (updated !== text) await writeFileAtomic(patchPath, updated, { mode: 0o600 });
  }
  const dependencies = {
    ...existing?.dependencies,
    [hostBundle]: 'file:' + bundle.replaceAll('\\', '/'),
    'novel-harness-bridge':
      'file:' +
      resolve(
        desktop ? '../plugins/novel-harness-bridge' : 'data/official-validation/integration/client-plugin',
      ).replaceAll('\\', '/'),
  };
  if (mode === 'removed') delete dependencies['dsh-purge'];
  else dependencies['dsh-purge'] ??= '1.1.82';
  const others = (existing?.dsh?.profile?.bundles ?? []).filter(
    (name) => !['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-purge', hostBundle].includes(name),
  );
  const manifest = {
    ...existing,
    name: 'dsh-profile-' + NOVEL_PROFILE,
    private: true,
    dependencies,
    dsh: {
      ...existing?.dsh,
      profile: {
        ...existing?.dsh?.profile,
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          ...(mode === 'removed' ? [] : ['dsh-purge']),
          hostBundle,
          ...others,
        ],
      },
    },
  };
  await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  await writeFileAtomic(
    join(bundle, 'package.json'),
    JSON.stringify({
      name: hostBundle,
      version: '0.0.0',
      private: true,
      type: 'module',
      exports: { './package.json': './package.json' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    { mode: 0o600 },
  );
  const nodeModules = join(profile, 'node_modules');
  await mkdir(nodeModules, { recursive: true });
  const ownershipPath = join(profile, '.novelharness-dependencies.json');
  let owned;
  if (dataRoot) {
    const record = await json(ownershipPath);
    assert(
      !record ||
        (record.format === 'novelharness-profile-dependencies-v1' &&
          record.targets &&
          typeof record.targets === 'object' &&
          !Array.isArray(record.targets) &&
          Object.values(record.targets).every((target) => typeof target === 'string')),
      'Unknown managed dependency ledger.',
    );
    owned = record?.targets ?? {};
  }
  await linkPrivate(nodeModules, hostBundle, bundle, false, owned);
  await linkPrivate(nodeModules, 'novel-harness-bridge', join(modules, 'novel-harness-bridge'), false, owned);
  await linkPrivate(nodeModules, 'dsh-purge', join(modules, 'dsh-purge'), mode === 'removed', owned);
  if (owned)
    await writeFileAtomic(
      ownershipPath,
      JSON.stringify({ format: 'novelharness-profile-dependencies-v1', targets: owned }),
      { mode: 0o600 },
    );
  return { profile, bundle, mode };
}

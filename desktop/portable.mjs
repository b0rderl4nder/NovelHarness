// Prepared DSH plugins must resolve the same per-process VFS after moving the runtime.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve('data/anonymous-runtime/cloud/official');
for (const plugin of [
  'workspace',
  'api-workspace-controller',
  'api-session-controller',
  'agent-instructions',
  'agent-loop',
]) {
  const file = join(root, 'node_modules/@deepseek-ai/dsh-' + plugin, 'lib/index.js');
  const target = join(root, 'novel', plugin === 'agent-loop' ? 'pre-step-compat.mjs' : 'storage.mjs');
  const portable = relative(dirname(file), target).replaceAll('\\', '/');
  const source = readFileSync(file, 'utf8');
  const result = source.replaceAll(JSON.stringify(pathToFileURL(target).href), JSON.stringify(portable));
  if (
    !result.includes(JSON.stringify(portable)) ||
    /file:\/\/\/[^"']*\/novel\/(?:storage|pre-step-compat)\.mjs/.test(result)
  )
    throw Error('Non-portable or missing DSH patch: ' + plugin);
  if (source !== result) writeFileSync(file, result);
}

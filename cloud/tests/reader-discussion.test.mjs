import test from 'node:test';
import assert from 'node:assert/strict';
import { readThrough, readerInput, createDiscussion } from '../official/novel/reader-discussion.mjs';
import { configureNovelProfile, NOVEL_PROFILE } from '../official/novel/profile.mjs';
import { mkdtemp, readFile, writeFile, mkdir, rm, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const input = {
  book: 'b-' + '1'.repeat(32),
  path: 'chapters/a.md',
  hash: 'ok',
  question: '你最惦记谁？',
  history: [],
};
function story() {
  const documents = ['chapters/z.md', 'note.md', input.path, 'chapters/future.md'].map((path) => ({
    path,
    category: path.startsWith('chapters/') ? 'chapter' : 'reference',
  }));
  return {
    run(op) {
      if (op.kind === 'list') return { documents };
      assert.equal(op.kind, 'read');
      assert(['chapters/z.md', input.path].includes(op.path));
      return {
        hash: 'ok',
        text: op.path === input.path ? '她拆开信。' : '车票背面写着明天。',
        outline: '剧透',
        draft: '草稿',
      };
    },
  };
}
test('reader follows manuscript order and stops at the selected chapter, ignoring drafts and outlines', () => {
  const { scope, content } = readerInput(input, story());
  assert.match(content, /车票背面.*她拆开信/);
  assert(!/剧透|草稿/.test(content));
  assert.equal(scope.count, 2);
  assert.throws(() => readerInput({ ...input, hash: 'old' }, story()), /更新/);
  assert.throws(() => readerInput({ ...input, path: 'note.md' }, story()), /正文/);
  const history = [{ question: '猜猜', answer: '我猜是他' }];
  assert.throws(() => readerInput({ ...input, history }, story()), /变动/);
  assert.match(readerInput({ ...input, history, version: scope.version }, story()).content, /我猜是他/);
  const cut = readThrough(story(), input, 3);
  assert.equal(cut.scope.partial, true);
  assert.equal(cut.scope.first, 2);
  assert.equal(cut.scope.characters, 3);
});
test('discussion enforces headers, exposes only visible text and supplies no tools or author session', async () => {
  let args;
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel')
        return { currentSelection: () => ({ provider: 'fixture', model: 'local' }) };
      assert.equal(name, 'llm');
      return {
        prepareCall: async (config) => ({
          config,
          async *stream(options) {
            args = options;
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text: '喜欢那张票' };
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '喜欢那张票' } };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        }),
      };
    },
  };
  const route = createDiscussion(ctx, story, async (req) => Buffer.from(await req.text()));
  const send = (headers) =>
    route(
      new Request('https://example.invalid/', { method: 'POST', headers, body: JSON.stringify(input) }),
      input.book,
    );
  assert.equal((await send({})).status, 415);
  const res = await send({ 'content-type': 'application/json', 'x-novel-reader': 'discuss' });
  const reply = await res.text();
  assert.match(reply, /喜欢那张票/);
  assert.match(reply, /"done":true/);
  assert.match(args.system, /忠实/);
  assert.equal(args.tools, undefined);
  assert.equal(args.sessionId, undefined);
  assert.equal(args.messages.length, 1);
});
test('upgrade unmounts old bundle and preserves unrelated profile entries and saved choices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nh-retire-'));
  try {
    const home = join(root, 'home'),
      profile = join(home, 'profiles', NOVEL_PROFILE),
      modules = join(root, 'modules');
    await mkdir(join(profile, 'node_modules'), { recursive: true });
    for (const name of ['dsh-purge', 'novel-harness-bridge'])
      await mkdir(join(modules, name), { recursive: true });
    await symlink(join(modules, 'dsh-purge'), join(profile, 'node_modules', 'dsh-purge'), 'junction');
    const grants = join(profile, 'pnpm-workspace.yaml');
    await writeFile(grants, 'allowBuilds:\n  dsh-purge: true\n  keep: true\n');
    const patch = join(profile, 'cordis.patch.yml');
    await writeFile(patch, '- insert:\n    - name: dsh-purge\n    - name: keep-me\n');
    await writeFile(
      join(profile, 'package.json'),
      JSON.stringify({
        dependencies: { 'dsh-purge': '1' },
        dsh: { profile: { bundles: ['keep-me', 'dsh-purge'] } },
      }),
    );
    for (let i = 0; i < 2; i++) await configureNovelProfile({ home, dataRoot: root, modules });
    for (const f of [patch, join(profile, 'package.json')]) {
      const raw = await readFile(f, 'utf8');
      assert.match(raw, /keep-me/);
      assert.doesNotMatch(raw, /dsh-purge/);
    }
    assert.match(await readFile(join(profile, 'purge-removed.json'), 'utf8'), /dsh-purge/);
    assert.doesNotMatch(await readFile(grants, 'utf8'), /dsh-purge/);
    assert.match(await readFile(grants, 'utf8'), /keep: true/);
    await assert.rejects(lstat(join(profile, 'node_modules', 'dsh-purge')), { code: 'ENOENT' });
    assert((await lstat(join(modules, 'dsh-purge'))).isDirectory());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

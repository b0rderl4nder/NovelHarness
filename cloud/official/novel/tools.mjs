// Reuse the exact running novel tool definitions against the same SQLite owner.
// No new agent loop, shadow transcript, proposal engine or permission modes.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assistantRevision } from './revision-scope.mjs';

export const name = 'novel-authoring-tools';
export const inject = [
  'novelStorage',
  'workingDirectory',
  'systemPrompt',
  'agents',
  'workspaceRegistry',
  'sessionQuery',
  'attachments',
];
export async function apply(ctx, config) {
  const worker = resolve('data/official-validation/integration/baseline/worker');
  const load = (name) => import(pathToFileURL(resolve(worker, name + '.mjs')));
  const [
    { installProposalTools },
    { installWritingRunTools },
    { novelRoot },
    { nativeRevisionRound },
    { installPoseTools },
  ] = await Promise.all([
    load('proposal-tools'),
    load('writing-run-tools'),
    load('novel-role'),
    load('novel-tools'),
    load('pose-tools'),
  ]);
  const storage = ctx.get('novelStorage');
  const instance = {
    sessions: { context: ctx },
    activeTurns: new Map(),
    ctx: { storage: storage.db },
    env: { DSH_EDGE_ACCESS_KEY: config.runKey },
    async listWorkspaces() {
      return {
        items: ctx
          .get('workspaceRegistry')
          .list()
          .map((item) => ({ path: item.path, title: item.title })),
      };
    },
  };
  instance[Symbol('workspace')] = { ready: async () => {}, provider: () => storage.fs, db: storage.db };
  installProposalTools(instance);
  installWritingRunTools(instance);
  installPoseTools(instance);
  ctx.on('tools/execute', (execution, next) => {
    const session = execution.agent?.session;
    const root = session ? novelRoot(ctx.get('workingDirectory').get(session)) : null;
    const id = root && nativeRevisionRound(execution);
    return assistantRevision.run(id ? { root, id } : null, next);
  });
  if (config.comfyConfig) {
    const [{ installComfyTools }, { installNovelTools }, { makeDocumentService }, { imageAsset }] =
      await Promise.all([
        import('./comfy-tools.mjs'),
        load('novel-tools'),
        load('novel-documents'),
        load('shared/illustrations'),
      ]);
    installComfyTools(
      instance,
      {
        fs: storage.fs,
        installNovelTools,
        makeDocumentService,
        imageAsset,
        sessionQuery: ctx.get('sessionQuery'),
        attachments: ctx.get('attachments'),
        backgroundJobs: ctx.get('jobs'),
      },
      config.comfyConfig,
    );
  }
  // Like the existing Edge role, read CURRENT registry metadata per assembly.
  // It is not a cached system identity, inferred from old messages, or another
  // book catalog. A synchronous registry read keeps directory/title coherent.
  ctx.get('systemPrompt').context({
    name: 'novel:book-identity',
    order: -90,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      if (!agent) return '';
      const root = novelRoot(ctx.get('workingDirectory').get(agent.session));
      if (!root) return '';
      const matches = ctx
        .get('workspaceRegistry')
        .list()
        .filter((item) => item.path === root);
      if (matches.length > 1) throw new Error('Ambiguous native book identity.');
      const title = matches[0]?.title;
      return JSON.stringify({
        id: root.slice('/workspace/novels/'.length),
        root,
        ...(typeof title === 'string' && title.trim() ? { title } : {}),
        ...(config.comfyConfig
          ? {
              imageTool:
                '用 novel_generate_image 画图、改图，presets 查看参数，对话附件用 chat:latest。用 novel_proposal_submit 的 illustrations 随完整章文交付首版图，入书后再按你的判断重画。生图失败或未就绪时先保存完整章文和已可用的插图。',
            }
          : {}),
      });
    },
  });
  ctx.provide('novelHost', instance);
}

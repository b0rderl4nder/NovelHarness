import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bindWorkflow, encodeIllustration, request, webpSize } from '../../shared/comfy-render.mjs';
import { compileVisualPrompt, referenceCanvas, regionLabels, visualAdjustments } from './comfy-presets.mjs';
import { chatImageReferences, loadChatImage } from './comfy-chat-images.mjs';
import { chapterDeliveryFor } from './comfy-chapter-delivery.mjs';
import { createComfySettings } from './comfy-settings.mjs';
import { createComfyGallery, ensureComfyJobs, recoverPromptId } from './comfy-jobs.mjs';
import { bindMossLoras, mossLoraPrompt } from './comfy-loras.mjs';
import { createComfyProgress, watchComfy } from './comfy-progress.mjs';
import {
  bindReferenceCrops,
  characterReferenceViews,
  characterSheetCount,
  characterSheetLayout,
  characterVisualTypes,
  createCharacterVisuals,
  identityBindings,
  referenceViewCrop,
  sheetCanvas,
  sheetGraph,
  visualCharacter,
} from './character-visuals.mjs';

const maxImageBytes = 16 * 1024 * 1024;
const jobId = /^[0-9a-f-]{36}$/;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const preferredVisualPresets = { anime: 'anima', realistic: 'moss-realistic' };

async function boundedImage(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxImageBytes) throw new Error('ComfyUI 原图超过 16 MiB，无法存入本书图集。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export function installComfyTools(
  instance,
  { fs, installNovelTools, makeDocumentService, imageAsset, attachments, sessionQuery, backgroundJobs },
  configPath,
  { waitMs = 12 * 60 * 1000, pollMs = 4000, backgroundAfterMs = 8000, backgroundPollMs = 12000 } = {},
) {
  const db = instance.ctx.storage;
  ensureComfyJobs(db);
  const find = (book, id) => db.one('SELECT * FROM novel_comfy_jobs WHERE book = ? AND id = ?', book, id);
  const findCall = (book, id) =>
    db.one('SELECT * FROM novel_comfy_jobs WHERE book = ? AND call_id = ?', book, id);
  const pendingSheet = (book, character) => db.one(`SELECT * FROM novel_comfy_jobs
    WHERE book=? AND images IS NULL AND abandoned IS NULL AND json_extract(recipe,'$.characterSheet.id')=?
    AND COALESCE(json_extract(recipe,'$.characterSheet.visualType'),'legacy')=? ORDER BY rowid DESC LIMIT 1`,
    book, character.id, character.visualType,
  );
  const settings = createComfySettings(db, configPath);
  const progress = createComfyProgress();
  const characterVisuals = createCharacterVisuals(db);
  const resolving = new Map();
  const background = new Map();
  const submitting = new Set();
  const recovering = (row) => jobResult(row, 'recovering', {
    backgroundJobId: background.get(row.id),
    progressCallId: row.call_id,
    next: '尚未收到回执，系统会核对并通知。继续独立工作或结束本轮，不要再次提交。',
  });
  function jobResult(row, status, extra = {}) {
    return {
      ...JSON.parse(row.recipe ?? '{}'), status, bookId: row.book, jobId: row.id, ...extra,
      ...(status === 'unknown' ? {
        next: '未收到回执，无法确认是否已提交。不要重复提交。可请作者到插画图集的生成批次核对或放弃此单。',
      } : {}),
      ...(status === 'abandoned' ? { next: '作者已放弃跟踪此单。只有在作者要求重试时才发起新任务。' } : {}),
    };
  }
  function completed(row, images) {
    const character = JSON.parse(row.recipe ?? '{}').characterSheet;
    return character
      ? jobResult(row, 'character-options', { images, characterVisual: characterVisuals.get(row.book, character) })
      : jobResult(row, 'ready', { images });
  }
  async function resolveJob(row, { signal, update, checkQueue }) {
    if (row.images) return completed(row, JSON.parse(row.images));
    if (row.abandoned) return jobResult(row, 'abandoned');
    if (submitting.has(row.id)) return jobResult(row, 'submitting');
    let config = JSON.parse(row.connection ?? 'null');
    if (!config) {
      const original = await settings.original();
      config = [...original.presets.values()].find((preset) => preset.revision === row.revision);
    }
    if (!config) return jobResult(row, row.prompt_id ? 'unavailable' : 'unknown');
    const base = new URL(config.base);
    if (!row.prompt_id) {
      const recovered = await recoverPromptId(base, row.id, signal);
      if (!recovered) return jobResult(row, 'unknown');
      db.run(`UPDATE novel_comfy_jobs SET prompt_id=? WHERE id=? AND book=?
        AND prompt_id IS NULL AND abandoned IS NULL`, recovered, row.id, row.book);
      row = find(row.book, row.id);
      if (!row || row.abandoned) return { status: 'abandoned' };
      if (row.images) return completed(row, JSON.parse(row.images));
    }
    const comfy = (route, options) => request(base, route, { ...options, signal });
    const historyPath = 'history/' + encodeURIComponent(row.prompt_id);
    let history = (await comfy(historyPath))[row.prompt_id];
    if (!history && checkQueue) {
      const queue = await comfy('queue');
      const contains = (items) => items?.some((item) => item?.[1] === row.prompt_id);
      if (contains(queue.queue_running)) return jobResult(row, 'generating');
      if (contains(queue.queue_pending)) return jobResult(row, 'queued');
      // The job may have finished between the history lookup and the queue snapshot.
      history = (await comfy(historyPath))[row.prompt_id];
      if (!history) return jobResult(row, 'unavailable');
    }
    if (!history) return jobResult(row, 'queued');
    if (history.status?.status_str === 'error') return jobResult(row, 'failed');
    const files = Object.values(history.outputs ?? {})
      .flatMap((node) => node.images ?? [])
      .filter((file) => file.type === 'output' && /\.(png|jpe?g|webp)$/i.test(file.filename))
      .slice(0, 4);
    if (!files.length) return jobResult(row, 'no-output');
    update?.('saving');
    const service = makeDocumentService(fs, db, row.book);
    const scratch = await mkdtemp(join(tmpdir(), 'novel-comfy-image-'));
    try {
      const assets = [];
      for (const file of files) {
        const response = await comfy('view', {
          query: { filename: file.filename, subfolder: file.subfolder ?? '', type: 'output' },
          binary: true,
        });
        const source = join(scratch, 'original' + /\.[a-z]+$/i.exec(file.filename)[0].toLowerCase());
        await writeFile(source, await boundedImage(response));
        const content = await encodeIllustration(
          config.ffmpeg,
          source,
          scratch,
          (bytes) => {
            const [width, height] = webpSize(bytes);
            return JSON.stringify(
              imageAsset(
                JSON.stringify({
                  format: 'novel-illustration-v1',
                  width,
                  height,
                  label: row.caption,
                  data: 'data:image/webp;base64,' + bytes.toString('base64'),
                }),
              ),
            );
          },
          signal,
        );
        assets.push(content);
      }
      signal?.throwIfAborted();
      const images = db.transactionSync(() => {
        const stored = find(row.book, row.id)?.images;
        if (stored) return JSON.parse(stored);
        const published = assets.map((content) => {
          const { width, height } = JSON.parse(content);
          return {
            imagePath: service.run({ kind: 'illustrations', action: 'upload', content }).imagePath,
            label: row.caption, width, height,
          };
        });
        const unique = [...new Map(published.map((image) => [image.imagePath, image])).values()];
        const character = JSON.parse(row.recipe ?? '{}').characterSheet;
        if (character)
          characterVisuals.record(row.book, character, unique.map(({ imagePath }) => imagePath));
        db.run('UPDATE novel_comfy_jobs SET images = ? WHERE book = ? AND id = ?', JSON.stringify(unique), row.book, row.id);
        return unique;
      });
      return completed(row, images);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  function reconcile(row, options) {
    if (row.images) return Promise.resolve(completed(row, JSON.parse(row.images)));
    if (!resolving.has(row.id)) {
      // The image belongs to the book even if the requesting tab or turn closes.
      const pending = resolveJob(row, { ...options, signal: AbortSignal.timeout(120_000) })
        .catch(() => {
          const current = find(row.book, row.id) ?? row;
          return jobResult(current, current.prompt_id ? 'retrying' : 'unknown');
        });
      resolving.set(row.id, pending);
      pending.finally(() => resolving.delete(row.id)).catch(() => {});
    }
    return resolving.get(row.id);
  }
  function trackInBackground(jobs, row, exec, live, watcher) {
    const current = background.get(row.id);
    if (current) return current;
    try {
      const id = jobs.start({
        kind: 'comfy',
        label: '小说插画 · ' + row.id,
        owner: exec.agent.session.id,
        ...(exec.rootCallId ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId } } : {}),
        outputLimitBytes: 2000,
        run() {
          const owner = new AbortController();
          const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(6 * 60 * 60 * 1000)]);
          async function finish() {
            let missing = 0;
            while (true) {
              await delay(backgroundPollMs, undefined, { signal });
              const result = await reconcile(find(row.book, row.id) ?? row, {
                checkQueue: true,
                update: live.update,
              });
              signal.throwIfAborted();
              if (result.status === 'abandoned') return { status: 'killed' };
              if (['unavailable', 'unknown'].includes(result.status) && ++missing < 3) continue;
              if (['queued', 'generating', 'retrying'].includes(result.status)) {
                if (!row.prompt_id) {
                  row = find(row.book, row.id) ?? row;
                  if (row.prompt_id) {
                    watcher?.track(row.prompt_id);
                    live.update('waiting');
                  }
                }
                missing = 0;
                continue;
              }
              const ready = ['ready', 'character-options'].includes(result.status);
              const next = result.next ?? (result.status === 'character-options'
                ? '候选已在原对话和图集显示；等待作者选择，无需再次生图。'
                : ready
                  ? '图已存入本书，继续本次尚未完成的写作或插画安排。'
                  : '本次生图未完成；简述状态，继续可独立完成的部分。');
              return {
                status: ready ? 'completed' : 'failed',
                ...(!ready ? { detail: next } : {}),
                result: JSON.stringify({
                  status: result.status,
                  jobId: row.id,
                  paths: result.images?.map(({ imagePath }) => imagePath),
                  next,
                }),
              };
            }
          }
          return {
            cancel: () => owner.abort(),
            done: finish()
              .catch(() => owner.signal.aborted
                ? { status: 'killed' }
                : { status: 'failed', detail: '同步等待超过时限' })
              .finally(() => {
                background.delete(row.id);
                watcher?.stop();
                live.end();
              }),
          };
        },
      });
      watcher?.retain();
      background.set(row.id, id);
      return id;
    } catch {
      // The job controller may be intentionally absent from this assistant preset.
      return null;
    }
  }
  instance.comfy = {
    settings,
    progress,
    ...createComfyGallery(db, characterVisuals, submitting),
    characterBook: (book) => makeDocumentService(fs, db, book),
    job(book, id, receiptOnly = false) {
      const row = jobId.test(id) && find(book, id);
      if (row && !row.prompt_id && !row.abandoned && background.has(id)) return recovering(row);
      if (receiptOnly && row && !row.prompt_id && !row.images)
        return jobResult(row, row.abandoned ? 'abandoned' : submitting.has(id) ? 'submitting' : 'unknown');
      return row ? reconcile(row, { checkQueue: true }) : null;
    },
    async abandon(book, id) {
      const row = jobId.test(id) && find(book, id);
      if (!row) return null;
      const current = await reconcile(row, { checkQueue: true });
      // A delayed receipt takes priority over the author's earlier snapshot.
      // Retain the call id so replaying this tool invocation can never resubmit.
      if (current.status !== 'unknown' || submitting.has(id)) return current;
      db.run(`UPDATE novel_comfy_jobs SET abandoned=1 WHERE id=? AND book=?
        AND images IS NULL AND prompt_id IS NULL AND abandoned IS NULL`, id, book);
      const after = find(book, id);
      return after?.abandoned ? jobResult(after, 'abandoned') : this.job(book, id);
    },
  };
  return installNovelTools(instance.sessions.context, ({ root, assertScope }) => {
    const book = root.slice('/workspace/novels/'.length);
    return [
      {
        name: 'novel_generate_image',
        description:
          '画图、改图和生成候选人设图。generate 填全部具名角色的 characters 和 visual_type，自动关联已选定妆。空镜或路人填 []。realistic（真人）和 anime（动漫）独立定妆。characters 查看定妆记录，presets 查看工作流。复用角色外观时优先用单人范围。shot 可选 full_body、close_up 或 whole，省略则优先复用已保存的正面全身，其次近景。多视图定妆还没有单人范围时，用 inspect 查看一次已选图，直接在 generate 的 character_crops 填当前图上的单人框，或用 character_reference_views 保存给以后复用。inspect 接受 chosen 路径，或一位角色的 character 和 visual_type。图片由工具读取、裁切和上传。缺少定妆时用 character_sheet 取候选。已排队或生成中时继续独立工作或结束本轮，等待通知后用 job_output 取结果。章节首版入书后再重画，revises 填图集路径。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: [
                'presets',
                'references',
                'inspect',
                'generate',
                'status',
                'characters',
                'character_sheet',
                'character_reference_views',
              ],
            },
            character: {
              type: 'string',
              maxLength: 80,
              description: 'character_sheet、inspect 或 character_reference_views 使用的一位角色姓名。',
            },
            new_variants: {
              type: 'boolean',
              description: '作者明确想看新一批候选时才用，会保留已选的人设图。',
            },
            characters: {
              type: 'array',
              items: { type: 'string', maxLength: 80 },
              maxItems: 4,
              uniqueItems: true,
              description: 'generate 必填，画面中所有具名人物的姓名，非人物图用 []。',
            },
            prompt: {
              type: 'string',
              maxLength: 12000,
              description: 'character_sheet 只写角色外貌、体型、服装和辨识细节，直接从角色资料提取，避免复用含场景、动作或镜头的插画提示。四视图由工具排版。',
            },
            caption: { type: 'string', maxLength: 160 },
            revises: { type: 'string', description: '可选，本次重画对应的已有 illustrations/ 路径。' },
            preset: { type: 'string', maxLength: 40 },
            visual_type: { type: 'string', enum: characterVisualTypes },
            shot: {
              type: 'string',
              enum: [...characterReferenceViews, 'whole'],
              description: '定妆参考范围。whole 明确用整张图，省略时优先复用已保存的全身或近景。',
            },
            character_crops: {
              type: 'array',
              maxItems: 4,
              description: '仅用于 generate。为本次生图指定单人裁切，覆盖该角色的已保存范围。',
              items: {
                type: 'object',
                properties: {
                  character: { type: 'string', maxLength: 80 },
                  reference: { type: 'string', description: 'inspect 所查看的当前定妆图路径。' },
                  box: {
                    type: 'array',
                    minItems: 4,
                    maxItems: 4,
                    items: { type: 'integer', minimum: 0, maximum: 1000 },
                    description: '原图上的单人框 [左,上,右,下]，单位是原图千分比。',
                  },
                },
                required: ['character', 'reference', 'box'],
                additionalProperties: false,
              },
            },
            views: {
              type: 'object',
              properties: Object.fromEntries(
                characterReferenceViews.map((view) => [
                  view,
                  {
                    type: 'array',
                    minItems: 4,
                    maxItems: 4,
                    items: { type: 'integer', minimum: 0, maximum: 1000 },
                    description: '当前定妆原图上的单人框 [左,上,右,下]，坐标为整张图的千分比。',
                  },
                ]),
              ),
              additionalProperties: false,
            },
            seed: { type: 'integer', minimum: 0, maximum: 4294967295 },
            style: {
              type: 'string',
              maxLength: 1000,
              description: '定妆画风可描述线条、上色和材质，布局由工具负责。',
            },
            composition: { type: 'string', maxLength: 1000, description: '场景插图的布局。定妆使用固定四视图。' },
            atmosphere: { type: 'string', maxLength: 1000, description: '场景插图的光线与氛围。定妆使用素底。' },
            negative_prompt: {
              type: 'string',
              maxLength: 4000,
              description: '定妆图应画出同一角色的多个视角，避免在负向提示词里排斥多视图。',
            },
            adjustments: {
              type: 'array',
              maxItems: 16,
              description: '按预设列出的范围或选项设置，数值填 number，枚举填 choice。',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', maxLength: 40 },
                  number: { type: 'number' },
                  choice: { type: 'string', maxLength: 100 },
                },
                required: ['name'],
                additionalProperties: false,
              },
            },
            regions: {
              type: 'array',
              minItems: 1,
              maxItems: 16,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', enum: regionLabels },
                  caption: { type: 'string', maxLength: 800 },
                  box: {
                    type: 'array',
                    minItems: 4,
                    maxItems: 4,
                    items: { type: 'integer', minimum: 0, maximum: 1000 },
                    description: '[左,上,右,下]，从左上角起，以 0–1000 表示相对位置。',
                  },
                  text: { type: 'string', maxLength: 160, description: '文字框要显示的逐字原文。' },
                },
                required: ['label', 'caption', 'box'],
                additionalProperties: false,
              },
            },
            reference: {
              type: 'string',
              maxLength: 256,
              description:
                'generate 的额外场景参考支持 chat:latest、对话图片 ID 或本书 illustrations/ 路径；角色定妆自动关联。inspect 可填图集路径，或用 character 和 visual_type 定位定妆。character_reference_views 必须填写当前定妆图路径。',
            },
            job_id: { type: 'string', description: 'status 使用本工具先前返回的任务 ID。' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string' },
          render(args, value) {
            if (args.action !== 'inspect') return [{ type: 'text', text: value }];
            const { attachment, label, width, height, imagePath, chapterDelivery } = JSON.parse(value);
            const caption = width && height ? `${label}（${width} × ${height}）` : label;
            return [
              {
                type: 'text',
                text: [caption, imagePath, chapterDelivery && JSON.stringify(chapterDelivery)].filter(Boolean).join('\n'),
              },
              { type: 'image', attachment },
            ];
          },
        },
        isConcurrencySafe: () => false,
        presentCall: ({ action }) => ({
          card: 'generic',
          kind: 'read',
          title:
            action === 'presets'
              ? '查看生图预设'
              : action === 'references'
                ? '查看对话参考图'
                : action === 'inspect'
                  ? '查看生成的图'
                  : action === 'character_sheet'
                    ? '生成候选人设图'
                    : action === 'characters'
                      ? '查看已定妆角色'
                      : action === 'character_reference_views'
                        ? '保存定妆图参考范围'
                        : action === 'status'
                          ? '查询插图任务'
                          : '生成插图',
        }),
        async execute(args, exec) {
          const { action, prompt, reference, job_id: id } = args;
          const sheet = action === 'character_sheet';
          const marking = action === 'character_reference_views';
          const generation = sheet || action === 'generate';
          const lookup = ['presets', 'references', 'characters', 'inspect'].includes(action);
          const references = () => chatImageReferences(sessionQuery, exec.agent.session.id, exec.signal);
          const service = makeDocumentService(fs, db, book);
          const chapterDelivery = () => chapterDeliveryFor(sessionQuery, exec, root, book, service);
          const keys =
            action === 'status'
              ? ['action', 'job_id']
              : marking
                ? ['action', 'character', 'visual_type', 'reference', 'views']
                : [
                    'action',
                    'prompt',
                    'caption',
                    ...(sheet ? ['character', 'new_variants'] : ['characters', 'revises', 'shot', 'character_crops']),
                    'reference',
                    'preset',
                    'visual_type',
                    'seed',
                    'style',
                    'composition',
                    'atmosphere',
                    'negative_prompt',
                    'adjustments',
                    'regions',
                  ];
          if (
            ![
              'presets',
              'references',
              'inspect',
              'status',
              'generate',
              'characters',
              'character_sheet',
              'character_reference_views',
            ].includes(action) ||
            (!lookup && Object.keys(args).some((key) => !keys.includes(key))) ||
            (!lookup && args.visual_type !== undefined && !characterVisualTypes.includes(args.visual_type)) ||
            (!lookup && args.shot !== undefined && args.shot !== 'whole' && !characterReferenceViews.includes(args.shot)) ||
            (marking &&
              (!characterVisualTypes.includes(args.visual_type) || typeof reference !== 'string')) ||
            (!lookup && args.revises !== undefined && !/^illustrations\/[a-f0-9]{64}\.json$/.test(args.revises)) ||
            (action === 'status'
              ? typeof id !== 'string' || !jobId.test(id)
              : generation && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12000))
          )
            throw new Error('生图任务参数无效。');
          assertScope(exec);
          if (action === 'characters')
            return JSON.stringify({ bookId: book, characters: characterVisuals.list(book) });
          if (marking) {
            const character = visualCharacter(args.character, args.visual_type);
            if (characterVisuals.get(book, character).chosen !== reference)
              throw new Error('只能标记作者当前选定的人设图。');
            const dimensions = service.run({ kind: 'illustrations', action: 'read', imagePath: reference });
            const characterVisual = characterVisuals.saveReferenceViews(
              book,
              character,
              reference,
              args.views,
              dimensions,
            );
            return JSON.stringify({ status: 'character-reference-saved', bookId: book, characterVisual });
          }
          if (action === 'references') {
            const found = await references();
            assertScope(exec);
            return JSON.stringify({
              references: [...found].map(([id, { name, width, height }]) => ({ id, name, width, height })),
            });
          }
          if (action === 'inspect') {
            let imagePath = reference;
            if (!imagePath) {
              const name = args.character || (args.characters?.length === 1 ? args.characters[0] : null);
              if (!name || !characterVisualTypes.includes(args.visual_type))
                throw new Error('查看插图需要 reference 路径，或一位角色的 character 和 visual_type。只需使用定妆时，generate 会自动关联。');
              imagePath = characterVisuals.get(book, visualCharacter(name, args.visual_type)).chosen;
              if (!imagePath) throw new Error('这位角色在该画风下还没有已选定妆图。可用 characters 查看。');
            }
            const { data, label, width, height } = service.run({
              kind: 'illustrations',
              action: 'read',
              imagePath,
            });
            const attachment = await attachments.saveImage({
              data: Buffer.from(data.split(',')[1], 'base64'),
              mediaType: 'image/webp',
              name: 'novel-illustration.webp',
            });
            const pending = await chapterDelivery();
            assertScope(exec);
            return JSON.stringify({
              attachment,
              imagePath,
              label: label || '本书插图',
              width,
              height,
              ...(pending ? { chapterDelivery: pending } : {}),
            });
          }
          let row = action === 'status' ? find(book, id) : generation ? findCall(book, exec.callId) : null;
          if (!row && action === 'status') throw new Error('找不到本书中的生图任务。');
          const result = (status, extra) => JSON.stringify(jobResult(row, status, extra));
          if (row?.images) return JSON.stringify(completed(row, JSON.parse(row.images)));
          if (row && !row.prompt_id && !row.abandoned && background.has(row.id))
            return JSON.stringify(recovering(row));
          if (action === 'status' || (row && !row.prompt_id)) {
            const current = await reconcile(row, { checkQueue: true });
            assertScope(exec);
            return JSON.stringify(current);
          }
          const existingBackground = row && background.get(row.id);
          if (existingBackground)
            return result('queued', { backgroundJobId: existingBackground, progressCallId: row.call_id });
          const state = (status, extra) => JSON.stringify({ status, bookId: book, ...extra });
          if (!row && (sheet || (Array.isArray(args.characters) && args.characters.length)) && !args.visual_type)
            return state('identify-visual-type', {
              next: '请按画面需求传入 visual_type：realistic（真人）或 anime（动漫）。',
            });
          const sheetCharacter = !row && sheet ? visualCharacter(args.character, args.visual_type) : null;
          let cast = [];
          const inlineCrops = new Map();
          if (!row && action === 'generate') {
            if (args.characters === undefined)
              return state('identify-characters', {
                next: '重试时传入 characters，列出画面中全部具名角色，无角色时填 []。',
              });
            cast = characterVisuals.resolve(book, args.characters, args.visual_type);
            const pending = cast.filter(({ chosen }) => !chosen);
            if (pending.length)
              return state('character-design-needed', {
                characters: pending,
                next: '为缺少候选的角色生成同一 visual_type 的候选，有候选的等作者定妆。正文可继续交付。',
              });
            if (args.character_crops !== undefined) {
              if (!Array.isArray(args.character_crops) || args.character_crops.length > 4 ||
                  (args.shot === 'whole' && args.character_crops.length))
                throw new Error('单人裁切最多四位，且不能与整张定妆模式同时使用。');
              for (const crop of args.character_crops) {
                const { id } = visualCharacter(crop?.character, args.visual_type);
                const selected = cast.find((character) => character.id === id);
                if (!selected || inlineCrops.has(id) || !Array.isArray(crop.box))
                  throw new Error('单人裁切必须对应画面中的角色，每位角色只能填一次。');
                if (crop.reference !== selected.chosen)
                  throw new Error('裁切所用的定妆已变化，请查看当前已选定妆图。');
                inlineCrops.set(id, crop.box);
              }
            }
            if (characterReferenceViews.includes(args.shot)) {
              const missing = cast.filter(({ id, referenceViews }) =>
                !inlineCrops.has(id) && !referenceViews?.[args.shot]);
              if (missing.length)
                return state('character-reference-views-needed', {
                  shot: args.shot,
                  characters: missing,
                  next: '用 inspect 查看一次 chosen，再在 generate 的 character_crops 填该角色的单人框，或先用 character_reference_views 保存范围。',
                });
            }
          }
          let checkedSheet;
          const existingSheet = (pending, status) => JSON.stringify(jobResult(pending, status, {
            progressCallId: pending.call_id,
            next: '已提交同一角色的这类候选，请等待本批完成。',
          }));
          if (sheetCharacter) {
            const characterVisual = characterVisuals.get(book, sheetCharacter);
            if (!args.new_variants) {
              if (characterVisual.chosen) return state('character-locked', { characterVisual });
              if (characterVisual.candidates.length >= 2) return state('character-options', { characterVisual });
            }
            checkedSheet = pendingSheet(book, sheetCharacter);
            if (checkedSheet) {
              if (!checkedSheet.prompt_id && background.has(checkedSheet.id))
                return JSON.stringify(recovering(checkedSheet));
              if (submitting.has(checkedSheet.id)) return existingSheet(checkedSheet, 'submitting');
              const active = progress.read(book, checkedSheet.call_id);
              if (active) return existingSheet(checkedSheet, active.stage === 'generating' ? 'generating' : 'queued');
              const current = await reconcile(checkedSheet, { checkQueue: true });
              assertScope(exec);
              if (['submitting', 'queued', 'generating', 'retrying', 'unknown'].includes(current.status))
                return existingSheet(checkedSheet, current.status);
              // If this very call recovered the missing batch, deliver it first.
              if (current.status === 'character-options' || !checkedSheet.prompt_id) return JSON.stringify(current);
            }
          }
          if (!row && action === 'generate' && (args.caption?.trim() || args.revises)) {
            const pending = await chapterDelivery();
            assertScope(exec);
            if (
              pending?.images.some((image) =>
                args.revises ? image.imagePath === args.revises : image.label === args.caption.trim(),
              )
            )
              return JSON.stringify({ status: 'deliver-chapter', bookId: book, chapterDelivery: pending });
          }
          const available = row?.connection ? null : row ? await settings.original() : await settings.load();
          assertScope(exec);
          if (action === 'presets')
            return JSON.stringify({
              defaultPreset: available.defaultPreset,
              defaultReferencePreset: available.defaultReferencePreset,
              selectedLoras: available.selectedLoras.map((id) => {
                const { label, trigger } = available.loras.get(id);
                return { id, label, trigger };
              }),
              presets: [...available.presets.values()].map((preset) => ({
                id: preset.id,
                label: preset.label,
                layout: preset.layout,
                reference: Object.hasOwn(preset.bindings, 'reference'),
                requiresReference: preset.requiresReference,
                seed: Object.hasOwn(preset.bindings, 'seed'),
                negativePrompt: Object.hasOwn(preset.bindings, 'negativePrompt'),
                characterSlots: [1, 2, 3, 4].filter((n) => identityBindings(preset, n, false)).length,
                controls: preset.controls,
                supportsMossLoras: preset.supportsMossLoras,
                ...(preset.guidance ? { guidance: preset.guidance } : {}),
              })),
            });
          let config = row
            ? row.connection
              ? JSON.parse(row.connection)
              : [...available.presets.values()].find((preset) => preset.revision === row.revision)
            : available.presets.get(
                args.preset ??
                  (reference
                    ? (available.defaultReferencePreset ?? available.defaultPreset)
                    : available.presets.has(preferredVisualPresets[args.visual_type])
                      ? preferredVisualPresets[args.visual_type]
                      : available.defaultPreset),
              );
          if (!config)
            throw new Error(
              row ? '生图预设已改变，无法从另一套预设查询此任务。' : '没有这个生图预设，请先查看预设列表。',
            );
          let identitySlots = [];
          let style = args.style;
          if (cast.length) {
            const hasSceneReference = Boolean(reference);
            identitySlots = identityBindings(config, cast.length, hasSceneReference);
            if (!identitySlots) {
              const candidates = new Set([
                available.presets.get(available.defaultReferencePreset),
                ...available.presets.values(),
              ]);
              for (const candidate of candidates) {
                if (!candidate) continue;
                const next = identityBindings(candidate, cast.length, hasSceneReference);
                if (!next) continue;
                style ??= config.label;
                config = candidate;
                identitySlots = next;
                break;
              }
            }
            if (!identitySlots)
              return state('character-reference-unavailable', {
                characters: cast.map(({ name }) => name),
                next: '当前工作流没有足够独立角色参考图输入，请选择兼容工作流。',
              });
          }
          const base = new URL(config.base);
          const loras = !row && config.supportsMossLoras
            ? available.selectedLoras.map((id) => available.loras.get(id))
            : [];
          const comfy = (route, options) => request(base, route, { ...options, signal: exec.signal });
          const jobs = backgroundJobs ?? exec.agent.ctx?.get('jobs');
          const candidateCount = sheetCharacter ? characterSheetCount : 0;
          const live = progress.begin(book, exec.callId, candidateCount);
          let watcher, handedOff = false;
          try {
            if (!row) {
              const refs = Object.fromEntries(
                cast.map(({ chosen }, index) => [identitySlots[index], chosen]),
              );
              if (reference) refs.reference = reference;
              if (config.requiresReference && !refs.reference) throw new Error('此编辑预设需要提供参考图。');
              const referenceCrops = {};
              const usedViews = cast.map(({ id, name, chosen, referenceViews }, index) => {
                const inline = inlineCrops.get(id);
                const shot = args.shot ?? characterReferenceViews.find((view) => referenceViews?.[view]);
                const box = inline ?? referenceViews?.[shot];
                if (box) referenceCrops[identitySlots[index]] = box;
                return { name, imagePath: chosen, ...(box ? { view: inline ? 'custom' : shot, box } : {}) };
              });
              const assets = {};
              for (const [key, path] of Object.entries(refs)) {
                if (!Object.hasOwn(config.bindings, key)) throw new Error('此工作流未配置参考图输入。');
                if (path.startsWith('chat:')) {
                  assets[key] = await loadChatImage(attachments, await references(), path, exec.signal);
                } else {
                  const { data, width, height } = service.run({
                    kind: 'illustrations',
                    action: 'read',
                    imagePath: path,
                  });
                  assets[key] = {
                    data: Buffer.from(data.split(',')[1], 'base64'),
                    mediaType: 'image/webp',
                    extension: 'webp',
                    width,
                    height,
                  };
                }
                assertScope(exec);
                if (assets[key].data.length > maxImageBytes) throw new Error('ComfyUI 参考图超过 16 MiB。');
              }
              const crops = Object.fromEntries(
                Object.entries(referenceCrops).map(([key, box]) => [
                  key,
                  referenceViewCrop(box, assets[key]),
                ]),
              );
              const chosen = { ...config.dimensions, ...visualAdjustments(config, args.adjustments) };
              const adjustments = sheetCharacter
                ? { ...sheetCanvas(config, chosen), ...chosen }
                : reference
                  ? { ...referenceCanvas(config.controls, chosen, assets.reference), ...chosen }
                  : chosen;
              const values = {
                ...config.values,
                ...Object.fromEntries(
                  Object.entries(config.controls).map(([key, control]) => [key, control.default]),
                ),
                ...adjustments,
                prompt: compileVisualPrompt(
                  config,
                  sheetCharacter
                    ? { prompt: mossLoraPrompt(prompt.trim(), loras) + '\n\n' + characterSheetLayout, style: args.style }
                    : { ...args, prompt: mossLoraPrompt(prompt, loras), style },
                  adjustments,
                ),
              };
              if (Object.hasOwn(config.bindings, 'negativePrompt')) {
                const [node, input] = config.bindings.negativePrompt[0];
                values.negativePrompt =
                  args.negative_prompt ?? values.negativePrompt ?? config.template[node].inputs[input];
              } else if (args.negative_prompt !== undefined) throw new Error('此工作流没有负向提示词输入。');
              const supportsSeed = Object.hasOwn(config.bindings, 'seed');
              if (
                args.seed !== undefined &&
                (!supportsSeed || !Number.isSafeInteger(args.seed) || args.seed < 0 || args.seed >= 2 ** 32)
              )
                throw new Error('此预设不支持固定种子，或种子超出 0–4294967295。');
              const seed = supportsSeed ? (args.seed ?? randomInt(2 ** 32)) : null;
              if (supportsSeed) values.seed = seed;
              for (const key of [
                'reference',
                'characterReference1',
                'characterReference2',
                'characterReference3',
                'characterReference4',
              ]) {
                if (!Object.hasOwn(config.bindings, key)) continue;
                const [node, input] = config.bindings[key][0];
                const switchKey = 'use' + key[0].toUpperCase() + key.slice(1);
                if (Object.hasOwn(config.bindings, switchKey)) values[switchKey] = Boolean(assets[key]);
                values[key] = assets[key] ? '' : (values[key] ?? config.template[node].inputs[input]);
              }
              const graph = bindReferenceCrops(
                bindWorkflow(config.template, config.bindings, values),
                config.bindings,
                crops,
                Object.keys(assets),
              );
              // A new assistant call ID is not a new request when the same
              // picture is still awaiting a receipt. Exclude an auto-picked seed.
              const requestHash = sheetCharacter ? undefined : sha(JSON.stringify([
                config.revision, { ...values, seed: args.seed }, crops, loras,
                Object.entries(assets).map(([key, asset]) => [key, sha(asset.data)]),
                args.caption, args.revises,
              ]));
              for (const [key, asset] of Object.entries(assets)) {
                const form = new FormData();
                form.set(
                  'image',
                  new Blob([asset.data], { type: asset.mediaType }),
                  sha(asset.data) + '.' + asset.extension,
                );
                const uploaded = await comfy('upload/image', { form });
                if (typeof uploaded.name !== 'string' || !uploaded.name)
                  throw new Error('ComfyUI 没有返回参考图回执。');
                const path = uploaded.subfolder ? uploaded.subfolder + '/' + uploaded.name : uploaded.name;
                values[key] = path;
                for (const [node, input] of config.bindings[key]) graph[node].inputs[input] = path;
              }
              const promptGraph = bindMossLoras(sheetCharacter ? sheetGraph(config, values) : graph, loras);
              assertScope(exec);
              const duplicate = findCall(book, exec.callId) ?? (requestHash && db.one(
                `SELECT * FROM novel_comfy_jobs WHERE book=? AND prompt_id IS NULL AND images IS NULL
                  AND abandoned IS NULL AND json_extract(connection,'$.requestHash')=? LIMIT 1`,
                book, requestHash,
              ));
              if (duplicate) {
                if (!duplicate.prompt_id && !duplicate.abandoned && background.has(duplicate.id))
                  return JSON.stringify(recovering(duplicate));
                const current = await reconcile(duplicate, { checkQueue: true });
                assertScope(exec);
                return JSON.stringify(current);
              }
              if (sheetCharacter) {
                const pending = pendingSheet(book, sheetCharacter);
                if (pending && pending.id !== checkedSheet?.id) {
                  if (!pending.prompt_id && background.has(pending.id)) return JSON.stringify(recovering(pending));
                  return existingSheet(pending, pending.prompt_id ? 'queued' : submitting.has(pending.id) ? 'submitting' : 'unknown');
                }
                // Another turn can finish its submission while this one prepares the graph.
                if (!args.new_variants) {
                  const latest = characterVisuals.get(book, sheetCharacter);
                  if (latest.chosen) return state('character-locked', { characterVisual: latest });
                  if (latest.candidates.length >= 2) return state('character-options', { characterVisual: latest });
                }
              }
              const job = randomUUID();
              db.run(
                'INSERT INTO novel_comfy_jobs (id, book, call_id, revision, caption, recipe, connection) VALUES (?, ?, ?, ?, ?, ?, ?)',
                job,
                book,
                exec.callId,
                config.revision,
                args.caption?.trim() || (sheetCharacter ? sheetCharacter.name + ' · 候选人设图' : 'AI 插图'),
                JSON.stringify({
                  preset: config.id,
                  seed,
                  ...(sheetCharacter ? { characterSheet: sheetCharacter } : {}),
                  ...(cast.length ? { characterReferences: usedViews } : {}),
                  ...(args.visual_type ? { visualType: args.visual_type } : {}),
                  ...(loras.length ? { loras: loras.map(({ id, strength }) => ({ id, strength })) } : {}),
                  ...(Object.keys(adjustments).length ? { adjustments } : {}),
                }),
                JSON.stringify({ base: base.href, ffmpeg: config.ffmpeg, requestHash }),
              );
              row = find(book, job);
              // A lost POST response is ambiguous. Retain the receipt and never submit it twice.
              submitting.add(job);
              let sent = false;
              try {
                watcher = await watchComfy(base, live, exec.signal, { candidateCount });
                exec.signal.throwIfAborted();
                sent = true;
                const submitted = await comfy('prompt', {
                  data: {
                    prompt: promptGraph,
                    extra_data: { novel_job_id: job, ...(watcher ? { preview_method: 'latent2rgb' } : {}) },
                    ...(watcher ? { client_id: watcher.clientId } : {}),
                  },
                });
                if (typeof submitted?.prompt_id === 'string' && submitted.prompt_id)
                  db.run('UPDATE novel_comfy_jobs SET prompt_id = ? WHERE id = ?', submitted.prompt_id, job);
              } catch (error) {
                if (!sent || (error.status >= 400 && error.status < 500 && error.status !== 408)) {
                  db.run('DELETE FROM novel_comfy_jobs WHERE id = ?', job);
                  if (!sent) throw error;
                  throw new Error('ComfyUI 拒绝了工作流，请检查节点和模型配置。');
                }
                exec.signal.throwIfAborted();
              } finally {
                submitting.delete(job);
              }
              row = find(book, job);
              if (!row.prompt_id) {
                const current = await reconcile(row, { checkQueue: true, update: live.update });
                assertScope(exec);
                if (current.status === 'unknown' && jobs?.start) {
                  live.update('recovering');
                  if (trackInBackground(jobs, row, exec, live, watcher)) {
                    handedOff = true;
                    return JSON.stringify(recovering(row));
                  }
                }
                if (!['queued', 'generating', 'retrying'].includes(current.status)) return JSON.stringify(current);
                row = find(book, job);
              }
              live.update(watcher ? 'queued' : 'waiting');
              watcher?.track(row.prompt_id);
            } else live.update('waiting');
            const startedWaiting = Date.now();
            const deadline = startedWaiting + (generation ? waitMs : 0);
            while (true) {
              const current = await reconcile(row, {
                update: live.update,
                checkQueue: Date.now() >= deadline,
              });
              assertScope(exec);
              if (jobs?.start && ['queued', 'generating', 'retrying'].includes(current.status) &&
                  (current.status === 'retrying' || Date.now() >= startedWaiting + backgroundAfterMs)) {
                const backgroundJobId = trackInBackground(jobs, row, exec, live, watcher);
                if (backgroundJobId) {
                  handedOff = true;
                  return JSON.stringify({ ...current, backgroundJobId, progressCallId: row.call_id,
                    next: '等待系统完成通知。继续独立工作或结束本轮，无需查询或重新提交。' });
                }
              }
              if (!['queued', 'generating'].includes(current.status) || Date.now() >= deadline)
                return JSON.stringify(current);
              await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, {
                signal: exec.signal,
              });
            }
          } finally {
            if (!handedOff) {
              watcher?.stop();
              live.end();
            }
          }
        },
      },
    ];
  });
}

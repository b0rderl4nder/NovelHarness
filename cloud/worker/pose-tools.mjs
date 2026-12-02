import { createHash } from 'node:crypto';
import { nativeWorkspace } from './native-workspace.mjs';
import { installNovelTools } from './novel-tools.mjs';
import {
  POSE_FORMAT,
  POSE_FIGURES,
  POSE_FIXED_JOINTS,
  POSE_FRAMINGS,
  POSE_JOINTS,
  POSE_ROOT_LIMITS,
  POSE_ROOT_YAW_LIMIT,
  POSE_TEXT_LIMITS,
  neutralPose,
  validatePose,
} from './shared/pose-contract.mjs';

export const POSE_FILE = '.novel-pose.json';
const maxBytes = 16384;
const idPattern = /^b-[a-f0-9]{32}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const actions = ['schema', 'inspect', 'set', 'patch'];
const revisionOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const angle = ([minimum, maximum]) => ({ type: 'number', minimum, maximum });
const vector = (limits) => ({
  type: 'array',
  minItems: 3,
  maxItems: 3,
  items: angle([Math.min(...limits.map(([min]) => min)), Math.max(...limits.map(([, max]) => max))]),
});
const actionParameter = {
  type: 'string',
  enum: actions,
  description:
    'schema 查看坐标和关节范围；inspect 查看本书目前姿势；set 从自然站姿开始；patch 保留未指定的关节和属性。',
};
const poseParameter = {
  type: 'object',
  description:
    'set 和 patch 必填。把自然语言动作转成关节角度。每个填写的关节都需要 [局部X,局部Y,局部Z] 三个角度。轻轻、稍微等小幅调整时，从当前角度增减约 5–12°。',
  properties: {
    label: { type: 'string', maxLength: POSE_TEXT_LIMITS.label, description: '给作者看的简短姿势名。' },
    description: {
      type: 'string',
      maxLength: POSE_TEXT_LIMITS.description,
      description: '用正常文字写下动作与关键细节，方便后续根据截图继续调整。',
    },
    root: {
      ...vector(POSE_ROOT_LIMITS),
      description: '[左右,高度,前后] 整体偏移，单位约为米。自然站姿 [0,0,0]。',
    },
    rootYaw: { ...angle(POSE_ROOT_YAW_LIMIT), description: '角色整体绕竖轴转向，正值向角色左侧。' },
    framing: {
      type: 'string',
      enum: POSE_FRAMINGS,
      description: '取景。full 为全身，waist-up 为腰部以上。只要求改关节时保留原值。',
    },
    figure: {
      type: 'string',
      enum: Object.keys(POSE_FIGURES),
      description: '绘画素体。作者指定体型时才更换，省略会保留当前选择。',
    },
    joints: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(POSE_JOINTS).map(([name, { limits, label }]) => [
          name,
          {
            ...vector(limits),
            description:
              label +
              '局部角度范围 [X,Y,Z] 各为 ' +
              limits.map(([min, max]) => min + ' 到 ' + max).join('、') +
              ' 度。',
          },
        ]),
      ),
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

const guide = {
  space: '角色自身左右。默认角色左侧是 +X，头顶是 +Y，脸朝 +Z。正面看时角色右侧在屏幕左边。',
  rotations:
    '所有角度用度，关节局部依次转 X、Y、Z，受上级关节影响。自然下垂的手脚用负 X 向前抬；躯干用正 X 向前倾。',
  elbows: '肘的 X 为负时屈向前方。肩向侧抬用左肩正 Z、右肩负 Z。先摆肩，再弯肘和调腕。',
  knees: '屈膝用正 X，髋用负 X 提腿向前。双脚站地的蹲姿还需降低 root 的 Y，避免脚飘起来。',
  figures: 'fixedJointsByFigure 中列出的部位只能随相邻关节活动。Q 版儿童用 spine 调整躯干。',
  example: {
    label: '右手举起打招呼',
    joints: { rightShoulder: [-22, 0, -62], rightElbow: [-105, 20, 0] },
  },
};

function assertBookRoot(fs, root) {
  for (const path of ['/workspace', '/workspace/novels', root]) {
    const stat = fs.lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('姿势只能保存到本书存储目录。');
  }
}

function read(fs, path, fault) {
  let stat;
  try {
    stat = fs.lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { revision: null, pose: neutralPose() };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > maxBytes)
    fault(409, '保存的姿势文件无效，未读取或覆盖。');
  const bytes = fs.readFileSync(path);
  if (bytes.byteLength !== stat.size) fault(409, '姿势文件已变化，请重新读取。');
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value?.version !== 1) throw new Error('版本错误');
    return { revision: revisionOf(bytes), pose: validatePose(value) };
  } catch {
    fault(409, '保存的姿势数据损坏，原始文件已保留。');
  }
}

function executePose(fs, bookId, args, fault, { fromTool = false } = {}) {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    !actions.includes(args.action) ||
    Object.keys(args).some((key) => !['action', 'pose', 'expected_revision'].includes(key))
  )
    fault(400, '姿势工具参数无效。');
  const { action, pose, expected_revision: expected } = args;
  const writing = action === 'set' || action === 'patch';
  if (writing ? !pose || !Object.keys(pose).length : pose !== undefined || expected !== undefined)
    fault(400, '仅设定和调整操作使用姿势数据及版本。');
  if (
    expected !== undefined &&
    expected !== null &&
    (typeof expected !== 'string' || !revisionPattern.test(expected))
  )
    fault(400, '姿势版本格式错误。');
  if (action === 'patch' && expected === undefined) fault(400, '调整前先 inspect，并提供当前姿势版本。');

  const path = '/workspace/novels/' + bookId + '/' + POSE_FILE;
  const before = read(fs, path, fault);
  const output = { format: POSE_FORMAT, bookId };
  if (action === 'schema')
    return {
      ...output,
      status: 'pose-schema',
      revision: before.revision,
      guide,
      rootLimits: POSE_ROOT_LIMITS,
      joints: POSE_JOINTS,
      figures: POSE_FIGURES,
      fixedJointsByFigure: POSE_FIXED_JOINTS,
    };
  if (!writing) return { ...output, status: before.revision ? 'pose-ready' : 'pose-empty', ...before };
  if (expected !== undefined && before.revision !== expected)
    fault(409, '姿势已有其他修改，请重新读取后再调整。', { currentRevision: before.revision });
  let current;
  try {
    current = validatePose(
      pose,
      action === 'patch' ? before.pose : { ...neutralPose(), figure: before.pose.figure },
    );
  } catch (error) {
    fault(400, error.message);
  }
  if (fromTool) {
    for (const name of POSE_FIXED_JOINTS[current.figure] ?? []) {
      if (Object.hasOwn(pose.joints ?? {}, name) && current.joints[name].some((angle) => angle !== 0))
        fault(
          400,
          POSE_FIGURES[current.figure] + '的' + POSE_JOINTS[name].label + '随腰部活动，请调整 spine。',
        );
    }
  }
  const bytes = new TextEncoder().encode(JSON.stringify(current));
  const revision = revisionOf(bytes);
  if (revision !== before.revision) fs.writeFileSync(path, bytes);
  return { ...output, status: 'pose-ready', revision, pose: current };
}

function toolFault(_status, message) {
  throw new Error(message);
}

export function runPoseTool(fs, db, bookId, args) {
  if (typeof bookId !== 'string' || !idPattern.test(bookId)) throw new Error('姿势工具仅适用于小说项目。');
  return db.transactionSync(() => {
    assertBookRoot(fs, '/workspace/novels/' + bookId);
    return executePose(fs, bookId, args, toolFault, { fromTool: true });
  });
}

// Called inside the manuscript service's transaction after its book receipt check.
export function runPoseDocumentOperation(fs, bookId, method, body, fault) {
  if (method === 'GET') return executePose(fs, bookId, { action: 'inspect' }, fault);
  if (method !== 'PUT') fault(405, '不支持此请求方式。');
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== 'pose' && key !== 'expected_revision') ||
    !Object.hasOwn(body, 'expected_revision') ||
    body.expected_revision === undefined
  )
    fault(400, '保存时必须提供读取到的姿势版本。');
  const { pose } = body;
  if (
    pose?.version !== 1 ||
    !['root', 'rootYaw', 'joints', 'label', 'description'].every((key) => Object.hasOwn(pose, key)) ||
    Object.keys(pose.joints ?? {}).length !== Object.keys(POSE_JOINTS).length
  )
    fault(400, '请提交完整的姿势。');
  return executePose(fs, bookId, { action: 'set', pose, expected_revision: body.expected_revision }, fault);
}

export function installPoseTools(instance) {
  return installNovelTools(instance.sessions.context, ({ root, assertScope }) => [
    {
      name: 'novel_pose',
      description:
        '把作者描述的动作或上传的姿势参考图摆成可旋转、可截图的 3D 人台。用 schema 查看坐标和关节范围，用 set 交付完整动作。半身像可设置 framing=waist-up，用人物整体转向和上身、头部的局部转动表现侧身和回眸。从已摆好的姿势继续调整时 inspect，再用 patch 保留其余关节和取景。分析参考图时先理解原图，依据人物自身左右摆姿势。本工具会返回可直接在对话里查看的 3D 预览。',
      parameters: {
        type: 'object',
        properties: {
          action: actionParameter,
          pose: poseParameter,
          expected_revision: {
            type: ['string', 'null'],
            description:
              'patch 必填，使用 inspect 或上次成功结果的 revision。初始值可以是 null；set 也可提供该值防止覆盖新版本。',
          },
        },
        additionalProperties: false,
        required: ['action'],
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      isConcurrencySafe: (args) => args?.action === 'inspect' || args?.action === 'schema',
      async execute(args, exec) {
        const { fs, db } = await nativeWorkspace(instance);
        assertScope(exec);
        return JSON.stringify(runPoseTool(fs, db, root.slice('/workspace/novels/'.length), args));
      },
    },
  ]);
}

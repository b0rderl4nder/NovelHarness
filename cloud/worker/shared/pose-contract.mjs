export const POSE_FORMAT = 'novel-pose-v1';
export const POSE_FRAMINGS = Object.freeze(['full', 'waist-up']);
export const POSE_FIGURES = Object.freeze({
  'realistic-adult-male': '写实 · 成年男',
  'realistic-adult-female': '写实 · 成年女',
  'realistic-child-male': '写实 · 男童',
  'realistic-child-female': '写实 · 女童',
  'anime-adult-male': '动漫 · 成年男',
  'anime-adult-female': '动漫 · 成年女',
  'anime-child-neutral': '动漫 · Q 版儿童',
});
export const POSE_FIXED_JOINTS = Object.freeze({ 'anime-child-neutral': Object.freeze(['pelvis', 'chest']) });
export const DEFAULT_POSE_FIGURE = 'realistic-adult-male';
export const POSE_ROOT_LIMITS = Object.freeze(
  [
    [-4, 4],
    [-0.85, 3],
    [-4, 4],
  ].map(Object.freeze),
);

function joint(label, limits) {
  return Object.freeze({ label, limits: Object.freeze(limits.map(Object.freeze)) });
}

// Rotations are local to the rest rig and are applied X, then Y, then Z.
export const POSE_JOINTS = Object.freeze({
  pelvis: joint('骨盆', [
    [-55, 55],
    [-65, 65],
    [-55, 55],
  ]),
  spine: joint('腰', [
    [-55, 65],
    [-45, 45],
    [-45, 45],
  ]),
  chest: joint('胸', [
    [-55, 65],
    [-65, 65],
    [-45, 45],
  ]),
  neck: joint('颈', [
    [-45, 45],
    [-60, 60],
    [-40, 40],
  ]),
  head: joint('头', [
    [-55, 55],
    [-85, 85],
    [-45, 45],
  ]),
  leftShoulder: joint('左肩', [
    [-175, 175],
    [-120, 120],
    [-145, 170],
  ]),
  leftElbow: joint('左肘', [
    [-155, 0],
    [-80, 80],
    [-25, 25],
  ]),
  leftWrist: joint('左腕', [
    [-100, 100],
    [-90, 90],
    [-45, 45],
  ]),
  rightShoulder: joint('右肩', [
    [-175, 175],
    [-120, 120],
    [-170, 145],
  ]),
  rightElbow: joint('右肘', [
    [-155, 0],
    [-80, 80],
    [-25, 25],
  ]),
  rightWrist: joint('右腕', [
    [-100, 100],
    [-90, 90],
    [-45, 45],
  ]),
  leftHip: joint('左髋', [
    [-125, 65],
    [-80, 80],
    [-80, 80],
  ]),
  leftKnee: joint('左膝', [
    [0, 145],
    [-25, 25],
    [-15, 15],
  ]),
  leftAnkle: joint('左踝', [
    [-65, 70],
    [-40, 40],
    [-40, 40],
  ]),
  rightHip: joint('右髋', [
    [-125, 65],
    [-80, 80],
    [-80, 80],
  ]),
  rightKnee: joint('右膝', [
    [0, 145],
    [-25, 25],
    [-15, 15],
  ]),
  rightAnkle: joint('右踝', [
    [-65, 70],
    [-40, 40],
    [-40, 40],
  ]),
});
export const POSE_ROOT_YAW_LIMIT = Object.freeze([-180, 180]);
export const POSE_TEXT_LIMITS = Object.freeze({ label: 80, description: 800 });

export function neutralPose() {
  return {
    version: 1,
    root: [0, 0, 0],
    rootYaw: 0,
    framing: 'full',
    figure: DEFAULT_POSE_FIGURE,
    joints: Object.fromEntries(Object.keys(POSE_JOINTS).map((name) => [name, [0, 0, 0]])),
    label: '自然站姿',
    description: '',
  };
}

function fields(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + '必须是对象。');
  if (Object.keys(value).some((key) => !Object.hasOwn(allowed, key)))
    throw new Error(label + '含有未支持的字段。');
}

function numberIn(value, [min, max], label) {
  if (!Number.isFinite(value) || value < min || value > max)
    throw new Error(label + '必须介于 ' + min + ' 和 ' + max + '。');
  // Canonical JSON keeps content revisions stable across harmless precision noise.
  return Math.round(value * 1000) / 1000 + 0;
}

function vector(value, limits, label) {
  if (!Array.isArray(value) || value.length !== 3) throw new Error(label + '必须包含三个数值。');
  return limits.map((range, index) => numberIn(value[index], range, label + '的 ' + 'XYZ'[index] + ' 轴'));
}

const poseFields = {
  version: 1,
  root: 1,
  rootYaw: 1,
  framing: 1,
  figure: 1,
  joints: 1,
  label: 1,
  description: 1,
};

// A whole pose has stable ordering, while a partial pose preserves every
// unspecified property of its base. Each joint change supplies all three axes.
export function validatePose(value, base = neutralPose()) {
  fields(value, poseFields, '姿势');
  if (Object.hasOwn(value, 'version') && value.version !== 1) throw new Error('此姿势版本不受支持。');
  const source = (name) => (Object.hasOwn(value, name) ? value[name] : base[name]);
  const supplied = Object.hasOwn(value, 'joints') ? value.joints : {};
  fields(supplied, POSE_JOINTS, '关节');
  const text = (name) => {
    const current = source(name);
    if (
      typeof current !== 'string' ||
      current.length > POSE_TEXT_LIMITS[name] ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(current)
    )
      throw new Error(name + ' 不是有效的姿势说明。');
    return current.trim();
  };
  const label = text('label');
  if (!label) throw new Error('姿势名称不能为空。');
  const framing = Object.hasOwn(value, 'framing') ? value.framing : (base.framing ?? 'full');
  if (!POSE_FRAMINGS.includes(framing)) throw new Error('姿势取景无效。');
  const figure = Object.hasOwn(value, 'figure') ? value.figure : (base.figure ?? DEFAULT_POSE_FIGURE);
  if (typeof figure !== 'string' || !Object.hasOwn(POSE_FIGURES, figure)) throw new Error('姿势素体无效。');
  return {
    version: 1,
    root: vector(source('root'), POSE_ROOT_LIMITS, '整体位置'),
    rootYaw: numberIn(source('rootYaw'), POSE_ROOT_YAW_LIMIT, '整体水平转向'),
    framing,
    figure,
    joints: Object.fromEntries(
      Object.entries(POSE_JOINTS).map(([name, { label, limits }]) => [
        name,
        vector(Object.hasOwn(supplied, name) ? supplied[name] : base.joints[name], limits, label),
      ]),
    ),
    label,
    description: text('description'),
  };
}

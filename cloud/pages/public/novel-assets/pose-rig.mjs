import { validatePose } from '../../../worker/shared/pose-contract.mjs';

const degrees = Math.PI / 180;
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const subtract = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const unit = (a) => scale(a, 1 / (Math.hypot(...a) || 1));

// Right-handed rotations in local coordinates, first X, then Y, then Z.
function rotation([x, y, z]) {
  const sx = Math.sin(x * degrees),
    cx = Math.cos(x * degrees);
  const sy = Math.sin(y * degrees),
    cy = Math.cos(y * degrees);
  const sz = Math.sin(z * degrees),
    cz = Math.cos(z * degrees);
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

export const rotate = (matrix, vector) => matrix.map((row) => dot(row, vector));
export const transform = (frame, vector) => add(frame.origin, rotate(frame.matrix, vector));
function compose(parent, offset, angles) {
  const matrix = rotation(angles);
  return {
    origin: transform(parent, offset),
    matrix: parent.matrix.map((row) =>
      [0, 1, 2].map(
        (column) => row[0] * matrix[0][column] + row[1] * matrix[1][column] + row[2] * matrix[2][column],
      ),
    ),
  };
}

const armColor = [200, 211, 216];
const legColor = [164, 181, 192];
const jointColor = [93, 116, 129];
const coreColor = [210, 220, 223];
const faceColor = [219, 225, 225];
const darkColor = [60, 78, 88];

export function poseScene(input) {
  const pose = validatePose(input);
  const root = { origin: pose.root, matrix: rotation([0, pose.rootYaw, 0]) };
  const joints = {},
    meshes = [],
    bones = [];
  function joint(name, parent, offset, restAngles = [0, 0, 0]) {
    const base = typeof parent === 'string' ? joints[parent] : root;
    const frame = compose(base, offset, add(restAngles, pose.joints[name] ?? [0, 0, 0]));
    joints[name] = frame;
    if (typeof parent === 'string') bones.push([base.origin, frame.origin]);
    return frame;
  }
  function mesh(parent, offset, radii, color, { detail = false, angles = [0, 0, 0], shoe = false } = {}) {
    const frame = compose(joints[parent], offset, angles);
    meshes.push({ ...frame, radii, color, detail, shoe });
  }

  joint('pelvis', root, [0, 0.947, 0]);
  joint('spine', 'pelvis', [0, 0.075, 0]);
  joint('chest', 'spine', [0, 0.146, 0.006]);
  joint('neck', 'chest', [0, 0.198, 0]);
  joint('head', 'neck', [0, 0.06, 0.002]);

  mesh('pelvis', [0, -0.015, -0.012], [0.157, 0.121, 0.115], legColor);
  mesh('spine', [0, 0.083, -0.012], [0.122, 0.148, 0.093], coreColor);
  mesh('chest', [0, 0.072, -0.006], [0.18, 0.158, 0.111], coreColor);
  mesh('neck', [0, 0.014, -0.003], [0.051, 0.08, 0.054], jointColor);
  mesh('head', [0, 0.08, 0.005], [0.09, 0.121, 0.099], faceColor);
  mesh('head', [0, 0.053, 0.099], [0.023, 0.032, 0.029], faceColor, { detail: true });
  mesh('head', [0, 0.021, 0.095], [0.026, 0.003, 0.004], jointColor, { detail: true });

  for (const side of ['left', 'right']) {
    const sign = side === 'left' ? 1 : -1;
    const shoulder = side + 'Shoulder',
      elbow = side + 'Elbow',
      wrist = side + 'Wrist';
    const hip = side + 'Hip',
      knee = side + 'Knee',
      ankle = side + 'Ankle';
    joint(shoulder, 'chest', [sign * 0.186, 0.13, 0], [0, 0, sign * 6]);
    joint(elbow, shoulder, [0, -0.281, 0]);
    joint(wrist, elbow, [0, -0.251, 0]);
    joint(hip, 'pelvis', [sign * 0.101, -0.043, 0]);
    joint(knee, hip, [0, -0.431, 0]);
    joint(ankle, knee, [0, -0.424, 0]);

    mesh('head', [sign * 0.036, 0.08, 0.096], [0.018, 0.007, 0.004], darkColor, { detail: true });
    mesh('head', [sign * 0.086, 0.061, 0.008], [0.015, 0.035, 0.023], faceColor, { detail: true });

    mesh(shoulder, [0, -0.02, 0], [0.075, 0.086, 0.071], armColor);
    mesh(shoulder, [0, -0.146, 0], [0.056, 0.149, 0.053], armColor);
    mesh(elbow, [0, -0.007, 0], [0.044, 0.049, 0.048], jointColor);
    mesh(elbow, [0, -0.122, 0], [0.049, 0.126, 0.048], armColor);
    mesh(wrist, [0, -0.011, 0], [0.034, 0.036, 0.034], jointColor);
    mesh(wrist, [0, -0.054, 0], [0.038, 0.057, 0.03], faceColor);
    mesh(wrist, [-sign * 0.027, -0.054, 0.023], [0.016, 0.038, 0.016], faceColor, {
      detail: true,
      angles: [8, 0, -sign * 24],
    });

    mesh(hip, [0, -0.025, 0], [0.084, 0.079, 0.088], legColor);
    mesh(hip, [0, -0.207, 0], [0.082, 0.221, 0.078], legColor);
    mesh(knee, [0, -0.009, 0.001], [0.061, 0.063, 0.06], jointColor);
    mesh(knee, [0, -0.178, -0.008], [0.061, 0.187, 0.06], legColor);
    mesh(knee, [0, -0.317, -0.002], [0.042, 0.11, 0.042], legColor);
    mesh(ankle, [0, -0.01, 0.075], [0.067, 0.039, 0.139], darkColor, { shoe: true });
    mesh(ankle, [0, 0.011, 0.053], [0.06, 0.048, 0.11], legColor);
  }
  return { pose, meshes, bones, joints };
}

function setOnFloor(pose) {
  const scene = poseScene(pose);
  // Lowest point of each rotated sole ellipsoid, measured along world Y.
  const lowest = Math.min(
    ...scene.meshes
      .filter((mesh) => mesh.shoe)
      .map(
        (mesh) =>
          mesh.origin[1] - Math.hypot(...mesh.matrix[1].map((value, axis) => value * mesh.radii[axis])),
      ),
  );
  return { ...scene.pose, root: [scene.pose.root[0], scene.pose.root[1] - lowest, scene.pose.root[2]] };
}

export const POSE_EXAMPLES = [
  setOnFloor({
    version: 1,
    label: '回身招手',
    description: '站定后微转上身，右手抬起向来人招手，左臂自然下垂。',
    rootYaw: -14,
    joints: {
      pelvis: [0, -5, 2],
      chest: [4, 18, -3],
      head: [3, 12, 0],
      rightShoulder: [-10, -75, -72],
      rightElbow: [-106, 0, -5],
      rightWrist: [8, 2, -10],
      leftShoulder: [10, 3, 4],
      leftElbow: [-18, 0, 0],
      leftHip: [-3, 0, 0],
      leftKnee: [5, 0, 0],
      rightHip: [1, -4, -6],
      rightKnee: [4, 0, 0],
      rightAnkle: [-5, 4, 4],
    },
  }),
  setOnFloor({
    version: 1,
    label: '蹲下拾物',
    description: '双膝弯曲下蹲，上身前倾，视线和右手朝向前下方。',
    rootYaw: 14,
    joints: {
      pelvis: [2, 0, 0],
      spine: [45, 0, 0],
      chest: [20, -7, -5],
      head: [-20, 0, 0],
      leftHip: [-83, 0, 11],
      leftKnee: [127, 0, 0],
      leftAnkle: [-46, 0, -9],
      rightHip: [-81, 0, -8],
      rightKnee: [125, 0, 0],
      rightAnkle: [-48, 0, 8],
      rightShoulder: [-49, 0, 12],
      rightElbow: [-10, 0, 0],
      rightWrist: [-2, 0, 0],
      leftShoulder: [-4, 0, 16],
      leftElbow: [-31, 0, 0],
    },
  }),
  setOnFloor({
    version: 1,
    label: '迈步回望',
    description: '左脚迈出，右脚后跟抬起，肩膀与头转向身后。',
    rootYaw: 57,
    joints: {
      pelvis: [0, 8, -3],
      spine: [3, -14, 4],
      chest: [3, -28, 2],
      neck: [0, -21, 0],
      head: [3, -28, 0],
      leftHip: [-30, 0, 2],
      leftKnee: [30, 0, 0],
      leftAnkle: [0, 0, -2],
      rightHip: [17, 0, -6],
      rightKnee: [24, 0, 0],
      rightAnkle: [-17, 0, 5],
      leftShoulder: [22, 6, 9],
      leftElbow: [-22, 0, 0],
      rightShoulder: [-38, 8, -14],
      rightElbow: [-50, 0, 0],
    },
  }),
];

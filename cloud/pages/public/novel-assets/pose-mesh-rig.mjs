import { poseScene } from './pose-rig.mjs';
import { POSE_JOINTS, validatePose } from '../../../worker/shared/pose-contract.mjs';

const primaryJoints = Object.keys(POSE_JOINTS);
const neutralFrames = poseScene({}).joints;
const jointsInnerscene = Object.freeze({
  pelvis: 'root',
  spine: 'spine05',
  chest: 'spine01',
  neck: 'neck01',
  head: 'head',
  leftShoulder: 'upperarm01.L',
  leftElbow: 'lowerarm01.L',
  leftWrist: 'wrist.L',
  rightShoulder: 'upperarm01.R',
  rightElbow: 'lowerarm01.R',
  rightWrist: 'wrist.R',
  leftHip: 'upperleg01.L',
  leftKnee: 'lowerleg01.L',
  leftAnkle: 'foot.L',
  rightHip: 'upperleg01.R',
  rightKnee: 'lowerleg01.R',
  rightAnkle: 'foot.R',
});

const jointsVroid = Object.freeze({
  pelvis: 'J_Bip_C_Hips',
  spine: 'J_Bip_C_Spine',
  chest: 'J_Bip_C_Chest',
  neck: 'J_Bip_C_Neck',
  head: 'J_Bip_C_Head',
  leftShoulder: 'J_Bip_L_UpperArm',
  leftElbow: 'J_Bip_L_LowerArm',
  leftWrist: 'J_Bip_L_Hand',
  rightShoulder: 'J_Bip_R_UpperArm',
  rightElbow: 'J_Bip_R_LowerArm',
  rightWrist: 'J_Bip_R_Hand',
  leftHip: 'J_Bip_L_UpperLeg',
  leftKnee: 'J_Bip_L_LowerLeg',
  leftAnkle: 'J_Bip_L_Foot',
  rightHip: 'J_Bip_R_UpperLeg',
  rightKnee: 'J_Bip_R_LowerLeg',
  rightAnkle: 'J_Bip_R_Foot',
});

const jointsMpfb = Object.freeze({
  pelvis: 'pelvis',
  spine: 'spine_01',
  chest: 'spine_03',
  neck: 'neck_01',
  head: 'head',
  leftShoulder: 'upperarm_l',
  leftElbow: 'lowerarm_l',
  leftWrist: 'hand_l',
  rightShoulder: 'upperarm_r',
  rightElbow: 'lowerarm_r',
  rightWrist: 'hand_r',
  leftHip: 'thigh_l',
  leftKnee: 'calf_l',
  leftAnkle: 'foot_l',
  rightHip: 'thigh_r',
  rightKnee: 'calf_r',
  rightAnkle: 'foot_r',
});

const jointsKiira = Object.freeze({
  spine: 'Bone',
  neck: 'Bone.009',
  head: 'Bone.010',
  leftShoulder: 'Bone.002',
  leftElbow: 'Bone.003',
  leftWrist: 'Bone.004',
  rightShoulder: 'Bone.006',
  rightElbow: 'Bone.007',
  rightWrist: 'Bone.008',
  leftHip: 'Bone.012',
  leftKnee: 'Bone.013',
  leftAnkle: 'Bone.014',
  rightHip: 'Bone.016',
  rightKnee: 'Bone.017',
  rightAnkle: 'Bone.018',
});

// The upstream KIIRA rig has a single torso bone. These positions are useful
// for the camera and skeleton, but do not provide independent rotations.
const markersKiira = Object.freeze({ pelvis: 'Bone', chest: 'Bone.001' });

const assetRigMaps = new Map([
  ['innerscene', jointsInnerscene],
  ['vroid', jointsVroid],
  ['mpfb', jointsMpfb],
  ['kiira', jointsKiira],
]);

function frameQuaternion(THREE, matrix) {
  return new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().set(...matrix[0], 0, ...matrix[1], 0, ...matrix[2], 0, 0, 0, 0, 1),
  );
}

// Each original GLB has a different anatomical bind basis. Retarget world
// rotation against its calibrated neutral orientation, then convert to the
// actual parent's local basis. Leave the imported weights and geometry intact.
export function createMeshPose(THREE, gltfScene, asset = {}) {
  const map = asset.joints ?? assetRigMaps.get(asset.rig ?? 'innerscene');
  if (!map) throw new Error('没有适配此姿势模型的骨架。');
  const object = new THREE.Group();
  gltfScene.rotation.y += asset.yaw ?? 0;
  gltfScene.scale.multiplyScalar(asset.scale ?? 1);
  object.add(gltfScene);
  let hasSkin = false;
  const originalBones = new Map();
  gltfScene.traverse((node) => {
    if (node.isSkinnedMesh) {
      hasSkin = true;
      // The loader's bind-pose sphere cannot cull a posed arm or a bent torso.
      node.frustumCulled = false;
    }
    // GLTFLoader sanitizes Object3D names for animation tracks, including
    // periods in many Blender rig names. The GLB name remains in userData.
    if (node.isBone) originalBones.set(node.userData.name ?? node.name, node);
  });
  if (!hasSkin) throw new Error('姿势模型没有可用的蒙皮。');

  const markerMap = asset.rig === 'kiira' ? markersKiira : {};
  const markers = Object.entries(markerMap);
  const supportedJoints = Object.freeze(primaryJoints.filter((name) => !Object.hasOwn(markerMap, name)));
  const unsupportedAngles = Object.fromEntries(markers.map(([name]) => [name, [0, 0, 0]]));
  function findBone(name, sourceName) {
    const bone = originalBones.get(sourceName);
    if (!bone) throw new Error('姿势模型缺少关节 ' + POSE_JOINTS[name].label + '。');
    return bone;
  }
  const bones = Object.fromEntries(supportedJoints.map((name) => [name, findBone(name, map[name])]));
  const locators = {
    ...bones,
    ...Object.fromEntries(markers.map(([name, sourceName]) => [name, findBone(name, sourceName)])),
  };
  if (new Set(Object.values(bones)).size !== supportedJoints.length)
    throw new Error('姿势模型的关节映射重复。');

  // The source stance has arms naturally down. Match the two limb directions
  // in neutral and preserve the imported wrist and finger orientation.
  const from = new THREE.Vector3();
  const to = new THREE.Vector3();
  const origin = new THREE.Vector3();
  const world = new THREE.Quaternion();
  const parent = new THREE.Quaternion();
  const delta = new THREE.Quaternion();
  const matrix = new THREE.Matrix4();
  function alignNeutral(fromJoint, toJoint) {
    const limb = bones[fromJoint];
    limb.getWorldPosition(origin);
    bones[toJoint].getWorldPosition(from).sub(origin).normalize();
    to.fromArray(neutralFrames[toJoint].origin)
      .sub(origin.fromArray(neutralFrames[fromJoint].origin))
      .normalize();
    limb.getWorldQuaternion(world);
    limb.parent.getWorldQuaternion(parent).invert();
    delta.setFromUnitVectors(from, to);
    limb.quaternion.copy(parent.multiply(delta).multiply(world));
  }
  for (const side of ['left', 'right']) {
    alignNeutral(side + 'Shoulder', side + 'Elbow');
    alignNeutral(side + 'Elbow', side + 'Wrist');
  }

  const bindings = supportedJoints.map((name) => ({
    name,
    bone: bones[name],
    neutral: bones[name].getWorldQuaternion(new THREE.Quaternion()),
    inverseSource: frameQuaternion(THREE, neutralFrames[name].matrix).invert(),
  }));
  const boundsForObject = () => new THREE.Box3().setFromObject(object, true);
  const floor = boundsForObject().min.y;
  if (!Number.isFinite(floor)) throw new Error('无法读取姿势模型的外形尺寸。');
  const objectRotation = new THREE.Quaternion();

  function update(input) {
    const pose = validatePose(input);
    const source = poseScene({ ...pose, rootYaw: 0, joints: { ...pose.joints, ...unsupportedAngles } });
    object.position.set(pose.root[0], pose.root[1] - floor, pose.root[2]);
    object.rotation.y = (pose.rootYaw * Math.PI) / 180;
    object.getWorldQuaternion(objectRotation);
    for (const { name, bone, neutral, inverseSource } of bindings) {
      const [x, y, z] = source.joints[name].matrix;
      matrix.set(...x, 0, ...y, 0, ...z, 0, 0, 0, 0, 1);
      delta.setFromRotationMatrix(matrix).multiply(inverseSource).multiply(neutral);
      world.copy(objectRotation).multiply(delta);
      bone.parent.getWorldQuaternion(parent).invert();
      bone.quaternion.copy(parent.multiply(world)).normalize();
    }
    object.updateMatrixWorld(true);
    const bounds = boundsForObject();
    const sourceFloor = Math.min(
      ...source.meshes
        .filter((part) => part.shoe)
        .map(
          (part) =>
            part.origin[1] - Math.hypot(...part.matrix[1].map((value, axis) => value * part.radii[axis])),
        ),
    );
    // Match the reference's ground contact despite different leg lengths.
    // Floating poses also keep their authored clearance in world units.
    to.set(0, sourceFloor - bounds.min.y, 0);
    object.position.add(to);
    object.updateMatrixWorld(true);
    bounds.translate(to);
    return {
      pose,
      joints: Object.fromEntries(
        Object.entries(locators).map(([name, bone]) => [name, bone.getWorldPosition(new THREE.Vector3())]),
      ),
      bounds,
    };
  }

  return { object, update, supportedJoints };
}

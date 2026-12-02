import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from '../tools/node_modules/three/build/three.module.js';
import { GLTFLoader } from '../tools/node_modules/three/examples/jsm/loaders/GLTFLoader.js';
import { createMeshPose } from '../pages/public/novel-assets/pose-mesh-rig.mjs';
import { POSE_EXAMPLES } from '../pages/public/novel-assets/pose-rig.mjs';

const originals = {
  female: '7e45ef5ef58d4e6a3aa17ef4078cb5ffb02c3964cef67c393973a6d4c0a8cbf8',
  male: '86c7cdfa989924b45e2e5110c131a4a4e6251ceb4e71246be68e468f3a32ca86',
};
const versions = {
  innerscene: { prefix: 'pose-adult-', wrist: (side) => `wrist.${side}` },
  vroid: { prefix: 'pose-anime-adult-', wrist: (side) => `J_Bip_${side}_Hand`, yaw: Math.PI },
  mpfb: { prefix: 'pose-child-', wrist: (side) => `hand_${side.toLowerCase()}` },
};

for (const [body, sha] of Object.entries(originals))
  for (const [rigName, { prefix, wrist, yaw }] of Object.entries(versions)) {
    test('the published ' + rigName + ' ' + body + ' body follows native pose controls', async () => {
      const location = new URL('../pages/public/novel-assets/' + prefix + body + '.glb', import.meta.url);
      const data = await readFile(location);
      if (rigName === 'innerscene') {
        assert.equal(
          createHash('sha256').update(data).digest('hex'),
          sha,
          'must preserve the original published GLB',
        );
      }
      const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      const { scene } = await new GLTFLoader().parseAsync(buffer, '');
      const rig = createMeshPose(THREE, scene, { rig: rigName, yaw });
      const standing = rig.update({});
      assert.equal(Object.keys(standing.joints).length, 17);
      assert(standing.joints.leftShoulder.x > standing.joints.rightShoulder.x);
      assert(Math.abs(standing.bounds.min.y) < 0.001);
      for (const side of ['left', 'right']) {
        const shoulder = standing.joints[side + 'Shoulder'];
        const elbow = standing.joints[side + 'Elbow'];
        const wrist = standing.joints[side + 'Wrist'];
        assert(shoulder.y > elbow.y && elbow.y > wrist.y, 'rest arms follow the native down pose');
        assert(Math.abs(wrist.x - shoulder.x) < 0.075, 'rest arms stay near the body');
      }

      const [wave, crouch, step] = POSE_EXAMPLES.map((example) => rig.update(example));
      assert(wave.joints.rightWrist.y > wave.joints.rightElbow.y);
      assert(wave.joints.leftWrist.y < wave.joints.leftElbow.y);
      const height = (state) => state.bounds.max.y - state.bounds.min.y;
      if (rigName === 'mpfb') assert(height(standing) > 1.2 && height(standing) < 1.4);
      assert(height(crouch) < height(standing) * 0.75);
      const stride = (state) => state.joints.leftAnkle.distanceTo(state.joints.rightAnkle);
      assert(stride(step) > stride(standing));
      for (const state of [crouch, step]) assert(Math.abs(state.bounds.min.y) < 0.001);

      const turned = rig.update({ rootYaw: 90 });
      for (const [name, point] of Object.entries(standing.joints)) {
        const rotated = new THREE.Vector3(point.z, point.y, -point.x);
        assert(turned.joints[name].distanceTo(rotated) < 1e-5, name + ' follows the root turn');
      }
      const lifted = rig.update({ root: [0, 0.5, 0] });
      assert(Math.abs(lifted.bounds.min.y - 0.5) < 0.001);
      assert(rig.update({}).bounds.min.distanceTo(standing.bounds.min) < 1e-8);

      const wrists = {};
      const names = ['L', 'R'].map(wrist);
      scene.traverse((node) => {
        const name = node.userData.name ?? node.name;
        if (node.isBone && names.includes(name)) wrists[name] = node;
      });
      const orientation = (side) =>
        wrists[wrist(side)].getWorldQuaternion(new THREE.Quaternion()).normalize();
      const leftBefore = orientation('L');
      const rightBefore = orientation('R');
      rig.update({ joints: { rightWrist: [13, 0, 0] } });
      assert(orientation('L').angleTo(leftBefore) < 1e-5);
      assert(Math.abs((orientation('R').angleTo(rightBefore) * 180) / Math.PI - 13) < 0.001);
    });
  }

test('the published KIIRA child uses the source torso bone and supports independent wrists', async () => {
  const location = new URL('../pages/public/novel-assets/pose-anime-child-neutral.glb', import.meta.url);
  const data = await readFile(location);
  const { scene } = await new GLTFLoader().parseAsync(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    '',
  );
  const rig = createMeshPose(THREE, scene, { rig: 'kiira', scale: 0.27 });
  assert.equal(rig.supportedJoints.length, 15);
  assert(!rig.supportedJoints.includes('chest'));
  assert(!rig.supportedJoints.includes('pelvis'));
  const standing = rig.update({});
  assert.equal(Object.keys(standing.joints).length, 17);
  assert(standing.bounds.max.y < 1.3);
  const [wave, crouch] = POSE_EXAMPLES.map((pose) => rig.update(pose));
  assert(wave.joints.rightWrist.y > wave.joints.rightElbow.y);
  assert(crouch.bounds.max.y < standing.bounds.max.y);
  for (const frame of [standing, wave, crouch]) assert(Math.abs(frame.bounds.min.y) < 0.015);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { installPoseTools, POSE_FILE, runPoseTool } from '../worker/pose-tools.mjs';
import { neutralPose, POSE_FORMAT, POSE_JOINTS, validatePose } from '../worker/shared/pose-contract.mjs';

const a = 'b-' + 'a'.repeat(32);
const b = 'b-' + 'b'.repeat(32);
const root = (id) => '/workspace/novels/' + id;
const missing = () => Object.assign(new Error('missing fixture'), { code: 'ENOENT' });

function fixture() {
  const directories = new Set(['/workspace', '/workspace/novels', root(a), root(b)]);
  const files = new Map();
  const symlinks = new Set();
  let writes = 0;
  const db = { transactionSync: (fn) => fn() };
  const fs = {
    db,
    lstatSync(path) {
      if (!directories.has(path) && !files.has(path) && !symlinks.has(path)) throw missing();
      return {
        isDirectory: () => directories.has(path) && !symlinks.has(path),
        isFile: () => files.has(path) && !symlinks.has(path),
        isSymbolicLink: () => symlinks.has(path),
        nlink: 1,
        size: files.get(path)?.byteLength,
      };
    },
    readFileSync: (path) => files.get(path),
    writeFileSync(path, bytes) {
      files.set(path, bytes);
      writes++;
    },
    unlinkSync: (path) => files.delete(path),
    mkdirSync: (path) => directories.add(path),
    statSync: (path) => fs.lstatSync(path),
    readdirSync: () => [],
  };
  const run = (args, id = a) => runPoseTool(fs, db, id, args);
  return { fs, db, files, symlinks, run, writes: () => writes };
}

test('pose contract creates independent rig states and rejects out-of-range or unknown joints', () => {
  const neutral = neutralPose();
  assert.equal(Object.keys(neutral.joints).length, Object.keys(POSE_JOINTS).length);
  const pose = validatePose({ label: '  回头  ', joints: { head: [2.12378, -54, 0] } }, neutral);
  assert.equal(pose.label, '回头');
  assert.deepEqual(pose.joints.head, [2.124, -54, 0]);
  assert.notEqual(pose.joints.leftKnee, neutral.joints.leftKnee);
  assert.deepEqual(neutral.joints.head, [0, 0, 0]);
  assert.throws(() => validatePose({ joints: { tail: [0, 0, 0] } }), /未支持/);
  assert.throws(() => validatePose({ joints: { leftElbow: [30, 0, 0] } }), /左肘/);
  assert.throws(() => validatePose({ joints: { leftKnee: [-20, 0, 0] } }), /左膝/);
  assert.throws(() => validatePose({ joints: { leftShoulder: [0, 0] } }), /三个/);
  assert.throws(() => validatePose({ root: [0, NaN, 0] }), /整体位置/);
  assert.throws(() => validatePose({ root: [0, -2, 0] }), /整体位置/);
  assert.throws(() => validatePose({ label: '   ' }), /名称不能为空/);
  assert.throws(() => validatePose({ pose: { joints: {} } }), /未支持/);
});

test('pose set, incremental patch and restore are book-scoped with version comparison', () => {
  const { run, writes } = fixture();
  const schema = run({ action: 'schema' });
  assert.equal(schema.format, POSE_FORMAT);
  assert.deepEqual(schema.joints, POSE_JOINTS);
  assert.equal(schema.revision, null);
  assert.equal(run({ action: 'inspect' }).status, 'pose-empty');
  assert.equal(writes(), 0);
  const set = run({
    action: 'set',
    expected_revision: null,
    pose: {
      label: '踮脚回头',
      root: [0, 0.07, 0],
      rootYaw: 20,
      description: '右手抬起，左腿向前。',
      joints: { rightElbow: [-80, 0, 0], leftHip: [-30, 0, 2], head: [-7, 45, 0] },
    },
  });
  assert.equal(set.status, 'pose-ready');
  assert.match(set.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(run({ action: 'inspect' }), set);
  const patch = run({
    action: 'patch',
    expected_revision: set.revision,
    pose: { joints: { rightElbow: [-120, 0, 0] } },
  });
  assert.notEqual(patch.revision, set.revision);
  assert.deepEqual(patch.pose.joints.rightElbow, [-120, 0, 0]);
  assert.deepEqual(patch.pose.joints.leftHip, set.pose.joints.leftHip);
  assert.deepEqual(patch.pose.root, set.pose.root);
  assert.equal(patch.pose.description, set.pose.description);
  assert.throws(() => run({ action: 'set', expected_revision: null, pose: { label: '站姿' } }), /其他修改/);
  assert.throws(
    () => run({ action: 'patch', expected_revision: set.revision, pose: { label: '站姿' } }),
    /其他修改/,
  );
  assert.throws(() => run({ action: 'patch', pose: { label: '站姿' } }), /inspect/);
  assert.deepEqual(
    run({
      action: 'patch',
      expected_revision: patch.revision,
      pose: { label: patch.pose.label },
    }),
    patch,
  );
  assert.equal(writes(), 2);
  assert.equal(run({ action: 'inspect' }, b).revision, null);
  assert.equal(run({ action: 'inspect' }, b).pose.label, neutralPose().label);
});

test('pose file refuses links and corrupt contents without replacing saved bytes', () => {
  const { files, run, symlinks, writes } = fixture();
  const path = root(a) + '/' + POSE_FILE;
  symlinks.add(path);
  assert.throws(() => run({ action: 'set', pose: { label: '站姿' } }), /文件无效/);
  symlinks.clear();
  const corrupt = new TextEncoder().encode('{unfinished');
  files.set(path, corrupt);
  assert.throws(() => run({ action: 'set', pose: { label: '站姿' } }), /损坏/);
  assert.equal(files.get(path), corrupt);
  assert.equal(writes(), 0);
});

test('native Agent exposes novel_pose only in a novel and preserves tool result snapshots', async () => {
  const { fs, db, writes } = fixture();
  let cwd = '/workspace';
  let created;
  const registered = [];
  const host = {
    on(evt, callback) {
      assert.equal(evt, 'agent/created');
      created = callback;
    },
    get(name) {
      assert.equal(name, 'workingDirectory');
      return { get: () => cwd };
    },
  };
  const instance = { sessions: { context: host }, ctx: { storage: db } };
  instance[Symbol('workspace')] = { ready() {}, provider: () => fs, db };
  const agent = { ctx: { get: () => ({ register: (tool) => registered.push(tool) }) }, session: {} };
  installPoseTools(instance);
  created({ agent });
  assert.equal(registered.length, 0);
  cwd = root(a) + '/chapters';
  created({ agent });
  assert.equal(registered.length, 1);
  const [tool] = registered;
  assert.equal(tool.name, 'novel_pose');
  const exec = { agent, signal: new AbortController().signal };
  const raw = await tool.execute(
    {
      action: 'set',
      pose: { label: '回头', joints: { head: [-10, 62, 0] } },
    },
    exec,
  );
  const snapshot = JSON.parse(raw);
  assert.deepEqual(tool.output.render({}, raw), [{ type: 'text', text: raw }]);
  assert.equal(snapshot.status, 'pose-ready');
  assert.equal(snapshot.bookId, a);
  assert.deepEqual(snapshot.pose.joints.head, [-10, 62, 0]);
  cwd = root(b);
  await assert.rejects(tool.execute({ action: 'inspect' }, exec), /workspace has changed/);
  assert.equal(writes(), 1);
});

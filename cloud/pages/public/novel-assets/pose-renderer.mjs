import {
  add,
  cross,
  dot,
  poseScene,
  POSE_EXAMPLES,
  rotate,
  scale,
  subtract,
  transform,
  unit,
} from './pose-rig.mjs';

const angles = {
  front: [0, 0.09],
  side: [Math.PI / 2, 0.09],
  back: [Math.PI, 0.09],
  'three-quarter': [0.52, 0.18],
};
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const vertical = [0, 1, 0];
const light = unit([-0.7, 1.4, 1.25]);
const fillLight = unit([1, 0.45, -0.45]);
const sky = '#111924',
  charcoal = '#243141';

function ellipsoidFaces(segments, rings) {
  function vertex(latitude, longitude) {
    const colatitude = (latitude * Math.PI) / rings,
      azimuth = (longitude * 2 * Math.PI) / segments;
    const radius = Math.sin(colatitude);
    return [radius * Math.cos(azimuth), Math.cos(colatitude), radius * Math.sin(azimuth)];
  }
  const faces = [];
  for (let row = 0; row < rings; row++) {
    for (let cell = 0; cell < segments; cell++) {
      const points = [
        vertex(row, cell),
        vertex(row + 1, cell),
        vertex(row + 1, cell + 1),
        vertex(row, cell + 1),
      ];
      if (row === 0) points.pop();
      if (row === rings - 1) points.splice(1, 1);
      faces.push({ points, center: scale(points.reduce(add), 1 / points.length) });
    }
  }
  return faces;
}
const bodyFaces = ellipsoidFaces(20, 13),
  detailFaces = ellipsoidFaces(10, 7);

function cameraOf(scene, azimuth, elevation, zoom, width, height) {
  const low = Math.min(...scene.meshes.map((part) => part.origin[1] - Math.max(...part.radii)));
  const high = Math.max(...scene.meshes.map((part) => part.origin[1] + Math.max(...part.radii)));
  const midpoint = (Math.max(-0.2, low) + high) / 2;
  const waistUp = scene.pose.framing === 'waist-up';
  const pelvis = scene.joints.pelvis.origin;
  const neck = scene.joints.neck.origin;
  const upperHeight = Math.max(0.56, high - pelvis[1]);
  const target = waistUp
    ? [(neck[0] + pelvis[0]) / 2, high - upperHeight / 2, (neck[2] + pelvis[2]) / 2]
    : [scene.pose.root[0], midpoint, scene.pose.root[2]];
  const distance = (waistUp ? upperHeight * 1.65 : 3.35) / zoom;
  const eye = add(
    target,
    scale(
      [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation)],
      distance,
    ),
  );
  const forward = unit(subtract(target, eye));
  const right = unit(cross(forward, vertical));
  const up = cross(right, forward);
  const focal = Math.min(width * 1.52, height * 1.42);
  const depth = (point) => dot(subtract(point, eye), forward);
  const project = (point) => {
    const relative = subtract(point, eye),
      z = dot(relative, forward);
    if (z <= 0.09) return null;
    return [width / 2 + (dot(relative, right) * focal) / z, height / 2 - (dot(relative, up) * focal) / z];
  };
  return { eye, depth, project };
}

function polygon(ctx, points) {
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  ctx.closePath();
}

function paintFloor(ctx, project, pose, scale) {
  const centerX = pose.root[0],
    centerZ = pose.root[2],
    step = 0.4,
    extent = 12;
  ctx.lineWidth = scale;
  function floorLine(a, b) {
    const points = [project(a), project(b)];
    if (!points[0] || !points[1]) return;
    ctx.moveTo(...points[0]);
    ctx.lineTo(...points[1]);
  }
  // Short segments allow the regular world grid to stop at the camera plane.
  for (let row = -extent; row <= extent; row++) {
    ctx.beginPath();
    ctx.strokeStyle = row === 0 ? '#4f657b55' : '#748da52a';
    for (let col = -extent; col < extent; col++) {
      const a = col * step,
        b = (col + 1) * step,
        c = row * step;
      floorLine([a + centerX, 0, c + centerZ], [b + centerX, 0, c + centerZ]);
      floorLine([c + centerX, 0, a + centerZ], [c + centerX, 0, b + centerZ]);
    }
    ctx.stroke();
  }
  for (let ring = 18; ring > 0; ring--) {
    const radius = (0.53 * ring) / 18;
    const outline = Array.from({ length: 36 }, (_, index) => {
      const angle = (index / 36) * Math.PI * 2;
      return project([centerX + radius * Math.cos(angle), 0.001, centerZ + 0.72 * radius * Math.sin(angle)]);
    });
    if (outline.some((p) => !p)) continue;
    polygon(ctx, outline);
    ctx.fillStyle = 'rgba(0,0,0,.042)';
    ctx.fill();
  }
}

function render(ctx, scene, azimuth, elevation, zoom, skeleton, selection) {
  const { width, height } = ctx.canvas;
  const { eye, project, depth } = cameraOf(scene, azimuth, elevation, zoom, width, height);
  const pixel = Math.max(0.75, Math.min(width, height) / 550);
  const background = ctx.createRadialGradient(
    width / 2,
    height * 0.42,
    0,
    width / 2,
    height * 0.42,
    Math.max(width, height) * 0.7,
  );
  background.addColorStop(0, charcoal);
  background.addColorStop(1, sky);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  paintFloor(ctx, project, scene.pose, pixel);

  const faces = [];
  for (const part of scene.meshes) {
    const local = (point) => point.map((coord, axis) => coord * part.radii[axis]);
    const away = unit(subtract(eye, part.origin));
    const mesh = part.detail ? detailFaces : bodyFaces;
    for (const face of mesh) {
      const normal = unit(
        rotate(
          part.matrix,
          face.center.map((coord, axis) => coord / part.radii[axis]),
        ),
      );
      if (dot(normal, away) < -0.025) continue;
      const points = face.points.map((point) => project(transform(part, local(point))));
      if (points.some((point) => !point)) continue;
      const shade = 0.43 + 0.51 * Math.max(0, dot(normal, light)) + 0.2 * Math.max(0, dot(normal, fillLight));
      const rgb = part.color.map((channel) => Math.round(Math.min(255, channel * shade + 9)));
      faces.push({
        points,
        rgb: 'rgb(' + rgb.join(',') + ')',
        depth: depth(transform(part, local(face.center))),
      });
    }
  }
  faces.sort((a, b) => b.depth - a.depth);
  if (skeleton) ctx.globalAlpha = 0.29;
  for (const face of faces) {
    polygon(ctx, face.points);
    ctx.fillStyle = face.rgb;
    ctx.fill();
    ctx.lineWidth = 0.68;
    ctx.strokeStyle = face.rgb;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  if (skeleton) {
    ctx.lineWidth = 2.15 * pixel;
    ctx.strokeStyle = '#9de8e6';
    ctx.lineCap = 'round';
    for (const bone of scene.bones) {
      const [from, to] = bone.map(project);
      if (!from || !to) continue;
      ctx.beginPath();
      ctx.moveTo(...from);
      ctx.lineTo(...to);
      ctx.stroke();
    }
    ctx.fillStyle = '#fcddac';
    for (const joint of Object.values(scene.joints)) {
      const point = project(joint.origin);
      if (!point) continue;
      ctx.beginPath();
      ctx.arc(...point, 3.2 * pixel, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  if (selection && scene.joints[selection]) {
    const center = project(scene.joints[selection].origin);
    if (!center) return;
    ctx.beginPath();
    ctx.arc(...center, 7 * pixel, 0, Math.PI * 2);
    ctx.lineWidth = 2 * pixel;
    ctx.strokeStyle = '#ffd183';
    ctx.stroke();
  }
}

export function createPoseRenderer(
  canvas,
  { pose = POSE_EXAMPLES[0], view = 'three-quarter', onChange, onPickJoint } = {},
) {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('浏览器无法创建姿势画布。');
  let [azimuth, elevation] = angles[view] ?? angles['three-quarter'];
  let scene = poseScene(pose),
    zoom = 1,
    skeleton = false,
    selection = null,
    frame = 0,
    disposed = false;
  const pointers = new Map();
  let tap;
  function draw() {
    frame = 0;
    const density = Math.min(devicePixelRatio || 1, 2);
    const width = Math.round(canvas.clientWidth * density),
      height = Math.round(canvas.clientHeight * density);
    if (!width || !height) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    render(ctx, scene, azimuth, elevation, zoom, skeleton, selection);
  }
  function schedule() {
    if (!disposed && !frame) frame = requestAnimationFrame(draw);
  }
  function orbit(dx, dy) {
    azimuth -= dx * 0.009;
    elevation = clamp(elevation + dy * 0.01, -0.12, 1.46);
    schedule();
    onChange?.('camera');
  }
  function magnify(factor) {
    zoom = clamp(zoom * factor, 0.59, 1.96);
    schedule();
    onChange?.('camera');
  }
  function pointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (pointers.size >= 2) return;
    tap = pointers.size ? null : { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, [event.clientX, event.clientY, 0]);
  }
  function pointerMove(event) {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const current = [event.clientX, event.clientY, 0];
    pointers.set(event.pointerId, current);
    if (tap && Math.hypot(current[0] - tap.x, current[1] - tap.y) > 5) tap = null;
    if (pointers.size === 1) orbit(current[0] - previous[0], current[1] - previous[1]);
    else {
      const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)[1];
      const lastDistance = Math.hypot(...subtract(previous, other));
      const nextDistance = Math.hypot(...subtract(current, other));
      if (lastDistance > 10 && nextDistance > 10) magnify(nextDistance / lastDistance);
    }
  }
  const dropPointer = (event) => pointers.delete(event.pointerId);
  function pickPointer(event) {
    dropPointer(event);
    if (!selection || !tap || tap.id !== event.pointerId || !onPickJoint) return;
    tap = null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((event.clientX - rect.left) * canvas.width) / rect.width;
    const y = ((event.clientY - rect.top) * canvas.height) / rect.height;
    const { depth, project } = cameraOf(scene, azimuth, elevation, zoom, canvas.width, canvas.height);
    const radius = (20 * canvas.width) / rect.width;
    const hit = Object.entries(scene.joints)
      .flatMap(([name, joint]) => {
        const point = project(joint.origin);
        if (!point) return [];
        const distance = Math.hypot(point[0] - x, point[1] - y);
        return distance <= radius ? [{ name, distance, depth: depth(joint.origin) }] : [];
      })
      .sort((a, b) => a.distance - b.distance || a.depth - b.depth)[0];
    if (hit) onPickJoint(hit.name);
  }
  function wheel(event) {
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 12 : event.deltaMode === 2 ? 100 : 1);
    magnify(Math.exp(-clamp(delta, -500, 500) * 0.0018));
  }
  function keydown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    switch (event.key) {
      case 'ArrowLeft':
        orbit(-24, 0);
        break;
      case 'ArrowRight':
        orbit(24, 0);
        break;
      case 'ArrowUp':
        orbit(0, 18);
        break;
      case 'ArrowDown':
        orbit(0, -18);
        break;
      case '+':
      case '=':
        magnify(1.13);
        break;
      case '-':
        magnify(1 / 1.13);
        break;
      default:
        return;
    }
    event.preventDefault();
  }
  canvas.style.touchAction = 'none';
  const controller = new AbortController();
  const options = { signal: controller.signal };
  canvas.addEventListener('pointerdown', pointerDown, options);
  canvas.addEventListener('pointermove', pointerMove, options);
  canvas.addEventListener('pointerup', pickPointer, options);
  for (const event of ['pointercancel', 'lostpointercapture'])
    canvas.addEventListener(event, dropPointer, options);
  canvas.addEventListener('wheel', wheel, { ...options, passive: false });
  canvas.addEventListener('keydown', keydown, options);
  const observer = new ResizeObserver(schedule);
  observer.observe(canvas);
  schedule();
  return {
    setPose(next) {
      scene = poseScene(next);
      schedule();
    },
    setView(next) {
      if (!Object.hasOwn(angles, next)) throw new Error('预览视角无效。');
      [azimuth, elevation] = angles[next];
      schedule();
    },
    setSkeleton(enabled) {
      skeleton = !!enabled;
      schedule();
    },
    setJointSelection(joint) {
      selection = joint;
      schedule();
    },
    resetCamera() {
      [azimuth, elevation] = angles['three-quarter'];
      zoom = 1;
      schedule();
    },
    capture({ width = 1440, height = 1440 } = {}) {
      const image = document.createElement('canvas');
      image.width = clamp(Math.round(width), 256, 2048);
      image.height = clamp(Math.round(height), 256, 2048);
      const output = image.getContext('2d', { alpha: false });
      if (!output) return Promise.reject(new Error('无法建立截图画布。'));
      render(output, scene, azimuth, elevation, zoom, skeleton);
      return new Promise((resolve, reject) =>
        image.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error('无法生成 PNG 姿势截图。'))),
          'image/png',
        ),
      );
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      controller.abort();
      pointers.clear();
    },
  };
}

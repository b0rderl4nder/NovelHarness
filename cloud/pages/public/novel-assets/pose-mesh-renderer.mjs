import * as THREE from './pose-vendor.mjs';
import { createMeshPose } from './pose-mesh-rig.mjs';

const assets = Object.freeze({
  'realistic-adult-male': { file: 'pose-adult-male.glb', rig: 'innerscene' },
  'realistic-adult-female': { file: 'pose-adult-female.glb', rig: 'innerscene' },
  'realistic-child-male': { file: 'pose-child-male.glb', rig: 'mpfb' },
  'realistic-child-female': { file: 'pose-child-female.glb', rig: 'mpfb' },
  'anime-adult-male': { file: 'pose-anime-adult-male.glb', rig: 'vroid', yaw: Math.PI },
  'anime-adult-female': { file: 'pose-anime-adult-female.glb', rig: 'vroid', yaw: Math.PI },
  'anime-child-neutral': { file: 'pose-anime-child-neutral.glb', rig: 'kiira', scale: 0.27 },
});

function releaseObject(object, keepMaterial, materialsOnly = false) {
  const resources = new Set();
  object.traverse((node) => {
    if (!materialsOnly && node.geometry) resources.add(node.geometry);
    if (!materialsOnly && node.skeleton) resources.add(node.skeleton);
    for (const material of [].concat(node.material ?? [])) {
      if (material === keepMaterial) continue;
      resources.add(material);
      for (const value of Object.values(material)) if (value?.isTexture) resources.add(value);
    }
  });
  for (const resource of resources) {
    resource.dispose();
    if (resource.isTexture) resource.source?.data?.close?.();
  }
}

export function createPoseMeshRenderer({ onContextLost } = {}) {
  const webgl = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  const world = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.015, 80);
  const light = new THREE.DirectionalLight(0xffffff, 2.15);
  light.position.set(-3, 4, 5);
  const rim = new THREE.DirectionalLight(0xffffff, 0.52);
  rim.position.set(3, 1, -4);
  world.add(new THREE.HemisphereLight(0xffffff, 0x768093, 2), light, rim);
  const material = new THREE.MeshStandardMaterial({ color: 0xe0e0e0, roughness: 0.86 });
  let loaded;
  let disposed = false;
  let contextLost = false;

  function loseContext(event) {
    event?.preventDefault();
    if (disposed || contextLost) return;
    contextLost = true;
    onContextLost?.();
  }

  function usable() {
    if (disposed || contextLost) return false;
    if (webgl.getContext().isContextLost()) loseContext();
    return !contextLost;
  }

  webgl.domElement.addEventListener('webglcontextlost', loseContext);

  return {
    async load(figure, signal) {
      if (!usable()) throw new Error('浏览器图形连接已中断。');
      const asset = assets[figure];
      if (!asset) throw new Error('此素体不可用。');
      const response = await fetch(new URL(asset.file, import.meta.url), {
        signal,
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error('无法读取当前素体。');
      const bytes = await response.arrayBuffer();
      signal.throwIfAborted();
      const { scene } = await new THREE.GLTFLoader().parseAsync(bytes, '');
      try {
        signal.throwIfAborted();
        if (!usable()) throw new Error('浏览器图形连接已中断。');
        const next = createMeshPose(THREE, scene, asset);
        releaseObject(scene, material, true);
        scene.traverse((node) => {
          if (!node.isMesh) return;
          node.material = material;
          node.frustumCulled = false;
        });
        this.clear();
        loaded = { ...next, scene };
        world.add(next.object);
      } catch (error) {
        releaseObject(scene, material);
        throw error;
      }
    },
    update(pose) {
      return loaded?.update(pose);
    },
    get supportedJoints() {
      return loaded?.supportedJoints;
    },
    draw(ctx, { eye, focal, target }) {
      if (!loaded || !usable()) return false;
      const { width, height } = ctx.canvas;
      if (webgl.domElement.width !== width || webgl.domElement.height !== height)
        webgl.setSize(width, height, false);
      camera.fov = (360 * Math.atan(height / (2 * focal))) / Math.PI;
      camera.aspect = width / height;
      camera.position.set(...eye);
      camera.lookAt(...target);
      camera.updateProjectionMatrix();
      webgl.render(world, camera);
      if (!usable()) return false;
      ctx.drawImage(webgl.domElement, 0, 0);
      return true;
    },
    clear() {
      if (!loaded) return;
      world.remove(loaded.object);
      releaseObject(loaded.scene, material);
      loaded = null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      webgl.domElement.removeEventListener('webglcontextlost', loseContext);
      this.clear();
      material.dispose();
      webgl.dispose();
      if (!webgl.getContext().isContextLost()) webgl.forceContextLoss();
    },
  };
}

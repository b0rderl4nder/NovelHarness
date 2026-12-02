import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from '../../node_modules/esbuild/lib/main.js';

const three = new URL('../tools/node_modules/three/', import.meta.url);
const { version, license } = JSON.parse(await readFile(new URL('package.json', three), 'utf8'));
if (version !== '0.181.2' || license !== 'MIT') throw new Error('Unexpected Three.js dependency.');
const notice = await readFile(new URL('LICENSE', three), 'utf8');
const result = await build({
  stdin: {
    contents: `
      export { Box3, DirectionalLight, Group, HemisphereLight, Matrix4,
        MeshStandardMaterial, PerspectiveCamera, Quaternion, Scene, Vector3, WebGLRenderer } from 'three';
      export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
    `,
    resolveDir: fileURLToPath(new URL('../tools/', import.meta.url)),
  },
  bundle: true,
  format: 'esm',
  minify: true,
  write: false,
  target: 'es2022',
  banner: { js: '/* Generated Three.js browser bundle.\n' + notice + '\n*/' },
});
await writeFile(
  new URL('../pages/public/novel-assets/pose-vendor.mjs', import.meta.url),
  result.outputFiles[0].text.replace(/[ \t]+$/gm, ''),
);

// 渲染管线自检：天空色球 + 发光粒子 + 不透明方块，用来确认 Bloom、景深、色调映射都正常。
import { BackSide, BufferAttribute, BufferGeometry, Mesh, MeshStandardMaterial, Points, ShaderMaterial, SphereGeometry } from 'three';
import { mulberry32 } from '../src/core/math';
import { createHarness } from './kit';

const h = createHarness({ title: 'pipeline selftest' });

const sky = new Mesh(
  new SphereGeometry(300, 32, 16),
  new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: { uTime: { value: 0 } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec3 vDir;
      void main() {
        float h = clamp(vDir.y * 0.5 + 0.5, 0.0, 1.0);
        vec3 top = vec3(0.004, 0.008, 0.035);
        vec3 mid = vec3(0.03, 0.10, 0.28);
        vec3 c = mix(mid, top, smoothstep(0.45, 0.9, h));
        float band = exp(-pow((vDir.y - 0.28 - 0.08 * sin(atan(vDir.z, vDir.x) * 3.0 + uTime)) * 9.0, 2.0));
        c += vec3(0.15, 0.9, 0.55) * band * 0.8;
        gl_FragColor = vec4(c, 1.0);
      }
    `,
  }),
);
h.add(sky);

const count = 20000;
const rng = mulberry32(7);
const positions = new Float32Array(count * 3);
const seeds = new Float32Array(count * 4);
for (let i = 0; i < count; i++) {
  const y = rng() * 6 + 0.8;
  const hh = (y - 0.75) / 6.25;
  const r = (3.0 * Math.pow(1 - hh, 0.92) + 0.06) * Math.sqrt(rng());
  const a = rng() * Math.PI * 2;
  positions[i * 3] = Math.cos(a) * r;
  positions[i * 3 + 1] = y;
  positions[i * 3 + 2] = Math.sin(a) * r;
  for (let k = 0; k < 4; k++) seeds[i * 4 + k] = rng();
}
const geometry = new BufferGeometry();
geometry.setAttribute('position', new BufferAttribute(positions, 3));
geometry.setAttribute('aSeed', new BufferAttribute(seeds, 4));

const points = new Points(
  geometry,
  new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: 2, // AdditiveBlending
    uniforms: { uTime: { value: 0 }, uScale: { value: 400 } },
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;
      uniform float uTime;
      uniform float uScale;
      varying vec3 vColor;
      void main() {
        vec3 p = position;
        p.y += sin(uTime * 1.5 + aSeed.x * 20.0) * 0.04;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float tw = 0.65 + 0.35 * sin(uTime * (2.0 + aSeed.y * 3.0) + aSeed.z * 30.0);
        gl_PointSize = clamp((0.035 + aSeed.w * 0.05) * tw * uScale / -mv.z, 1.0, 22.0);
        vColor = mix(vec3(0.55, 0.82, 1.0), vec3(1.0, 0.84, 0.5), step(0.8, aSeed.x)) * (1.2 + aSeed.y * 1.6) * tw;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float a = smoothstep(0.5, 0.0, d);
        gl_FragColor = vec4(vColor * a, a);
      }
    `,
  }),
);
h.add(points);

const box = new Mesh(new SphereGeometry(0.5, 32, 16), new MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }));
box.position.set(4.2, 1.2, 3.2);
h.add(box);

h.onTick((_dt, t) => {
  sky.material.uniforms.uTime.value = t;
  points.material.uniforms.uTime.value = t;
  points.material.uniforms.uScale.value = (h.renderer.domElement.height ?? 900) * 0.55;
});

// 环境模块预览页：极光天空 + 星空 + 远山 + 地面 + 雪，
// 外加几个仅用于预览的占位物，用来判断环境与树的比例、遮挡与倒影关系。
//
// 在 harness 的 URL 参数（?q= ?t= ?cam= ?orbit=1）之外，本页另加：
//   ?hide=sky,stars,mountains,ground,snow,props   隐藏指定模块（排错用）
//   ?pulse=1                                       每 4 秒触发一次 pulse，检查爆发增亮
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  SphereGeometry,
  Vector2,
  Vector3,
} from 'three';
import { mulberry32, TAU } from '../src/core/math';
import { PALETTE } from '../src/core/palette';
import { SPIRAL_STRANDS, TREE, branchPoint, spiralPoint } from '../src/particles/treeShape';
import { AuroraSky } from '../src/effects/AuroraSky';
import { Ground } from '../src/effects/Ground';
import { Mountains } from '../src/effects/Mountains';
import { Snowfall } from '../src/effects/Snowfall';
import { StarField } from '../src/effects/StarField';
import type { SceneModule } from '../src/core/types';
import { createHarness } from './kit';

const SAMPLE_VERTEX = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  attribute float aMirror;
  uniform float uViewportHeight;
  varying vec3 vColor;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(aSize * uViewportHeight * 0.5 * projectionMatrix[1][1] / max(-mv.z, 0.1), 1.5, 9.0);
    vColor = aColor * (1.0 - 0.72 * aMirror);
    gl_Position = projectionMatrix * mv;
  }
`;
const SAMPLE_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    float a = exp(-d * d * 4.0) * (1.0 - smoothstep(0.8, 1.0, d));
    gl_FragColor = vec4(vColor, a);
  }
`;

const h = createHarness({ title: 'env · 极光 / 星空 / 远山 / 地面 / 雪' });

// ---- 五个环境模块 ---------------------------------------------------------
const sky = new AuroraSky(h.quality);
const stars = new StarField(h.quality);
const mountains = new Mountains(h.quality);
const ground = new Ground(h.quality);
const snow = new Snowfall(h.quality);
const modules: Array<[string, SceneModule]> = [
  ['sky', sky],
  ['stars', stars],
  ['mountains', mountains],
  ['ground', ground],
  ['snow', snow],
];
const hide = new Set((h.params.get('hide') ?? '').split(',').filter(Boolean));
for (const [name, module] of modules) {
  if (!hide.has(name)) h.add(module.object3D);
}

// 调试句柄：配合 scripts/probe.mjs 的 --eval 在运行时切换状态（例如 window.__env.stars.setIntensity(0.1)）
(window as unknown as { __env: unknown }).__env = { h, sky, stars, mountains, ground, snow };

// ---- 仅预览用的占位物 -----------------------------------------------------
if (!hide.has('props')) {
  // 1) 树底一个发光小面片（略高于 Bloom 阈值，用来确认 Bloom 与地面光池的关系；
  //    强度故意不大，免得它的光晕盖住地面、干扰对亮度的判断）
  const glow = new Mesh(new PlaneGeometry(1.4, 0.9), new MeshBasicMaterial({ color: new Color(0.95, 0.78, 0.46), side: DoubleSide }));
  glow.position.set(0, 0.6, 0.2);
  h.add(glow);

  // 2) 树顶占位星：判断最亮的小主体放在天空带 / 山脊前是否仍然突出
  const tip = new Mesh(new SphereGeometry(0.22, 24, 16), new MeshBasicMaterial({ color: new Color(1.6, 1.3, 0.7) }));
  tip.position.set(0, TREE.starY, 0);
  h.add(tip);

  // 3) 由 branchPoint 构成的线框树轮廓：判断环境与树的比例关系
  h.add(buildTreeWireframe());

  // 4) 加色示例粒子：树冠体积内的一批，加上它们的镜像——
  //    用来确认倒影会透过（不写深度的）地面显示，且不会跑到地平线以上
  h.add(...buildSampleParticles());
}

// ---- 每帧 -----------------------------------------------------------------
const drawingBuffer = new Vector2();
let lastBeat = -1;
const pulseTest = h.params.get('pulse') === '1';

const resize = (): void => {
  h.renderer.getDrawingBufferSize(drawingBuffer);
  const pr = h.renderer.getPixelRatio();
  for (const [, module] of modules) module.resize?.(drawingBuffer.x, drawingBuffer.y, pr);
};
resize();
window.addEventListener('resize', resize);

h.onTick((dt, t) => {
  for (const [, module] of modules) module.update(dt, t);
  if (pulseTest) {
    const beat = Math.floor(t / 4);
    if (beat !== lastBeat) {
      lastBeat = beat;
      sky.pulse(1);
      ground.pulse(1);
    }
  }
});

// ===========================================================================
// 占位物的构建
// ===========================================================================

/** 线框树：每个枝层 24 个方位的枝条轮廓 + 螺旋光带 + 树干与树顶星 */
function buildTreeWireframe(): LineSegments {
  const points: number[] = [];
  const p = new Vector3();
  const q = new Vector3();
  const seg = (a: Vector3, b: Vector3): void => {
    points.push(a.x, a.y, a.z, b.x, b.y, b.z);
  };
  for (let tier = 0; tier < TREE.tiers; tier++) {
    for (let k = 0; k < 24; k++) {
      const angle = (k / 24) * TAU;
      for (let s = 0; s < 12; s++) {
        branchPoint(tier, angle, s / 12, p);
        branchPoint(tier, angle, (s + 1) / 12, q);
        seg(p, q);
      }
    }
  }
  for (let strand = 0; strand < SPIRAL_STRANDS; strand++) {
    for (let i = 0; i < 240; i++) {
      spiralPoint(strand, i / 240, p);
      spiralPoint(strand, (i + 1) / 240, q);
      seg(p, q);
    }
  }
  seg(new Vector3(0, 0, 0), new Vector3(0, TREE.starY, 0));
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(points), 3));
  const material = new LineBasicMaterial({
    color: new Color(0.16, 0.34, 0.62),
    transparent: true,
    opacity: 0.55,
    blending: AdditiveBlending,
    depthWrite: false,
  });
  return new LineSegments(geometry, material);
}

/**
 * 示例粒子：树冠体积内的 700 颗，加上它们的镜像；另有地面上 6 颗标记。
 */
function buildSampleParticles(): Points[] {
  const rng = mulberry32(0x0d0f);
  const count = 700;
  const positions: number[] = [];
  const colors: number[] = [];
  const sizes: number[] = [];
  const cold = new Color(PALETTE.iceBlue);
  const warm = new Color(PALETTE.silverWhite).lerp(new Color(PALETTE.gold), 0.5);
  const tint = new Color();
  for (let i = 0; i < count; i++) {
    const hh = rng();
    const y = 0.8 + hh * 6.0;
    const r = (3.0 * Math.pow(1 - hh, 0.92) + 0.06) * Math.sqrt(rng());
    const a = rng() * TAU;
    positions.push(Math.cos(a) * r, y, Math.sin(a) * r);
    tint.copy(cold).lerp(warm, rng() * 0.6);
    const k = 0.9 + rng() * 1.5;
    colors.push(tint.r * k, tint.g * k, tint.b * k);
    sizes.push(0.03 + rng() * 0.03);
  }
  // 地面上的一圈标记：确认地面高度与加色粒子的落点（地面不写深度，倒影会从它下面透出来）
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * TAU;
    positions.push(Math.cos(a) * 5, 0.05, Math.sin(a) * 5);
    colors.push(1.6, 0.7, 0.3);
    sizes.push(0.06);
  }
  const total = positions.length / 3;
  const pos = new Float32Array(positions);
  const col = new Float32Array(colors);
  const size = new Float32Array(sizes);
  const mirror = new Float32Array(total);
  const mPos = new Float32Array(positions);
  for (let i = 0; i < total; i++) {
    mPos[i * 3 + 1] = -mPos[i * 3 + 1];
    mirror[i] = 1;
  }

  const make = (data: Float32Array, mirrorFlag: Float32Array, depthTest: boolean, order: number): [Points, ShaderMaterial] => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(data, 3));
    geometry.setAttribute('aColor', new BufferAttribute(col, 3));
    geometry.setAttribute('aSize', new BufferAttribute(size, 1));
    geometry.setAttribute('aMirror', new BufferAttribute(mirrorFlag, 1));
    const material = new ShaderMaterial({
      uniforms: { uViewportHeight: { value: 900 } },
      vertexShader: SAMPLE_VERTEX,
      fragmentShader: SAMPLE_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest,
      blending: AdditiveBlending,
    });
    const points = new Points(geometry, material);
    points.renderOrder = order;
    points.frustumCulled = false;
    return [points, material];
  };
  // 镜像的那组与集成方画「倒影」的方式一致：加色、depthTest: true、不写深度、排在地面（-20）之后。
  // 地面同样不写深度，所以倒影会透过地面显示出来；两组都排在地轨 / 雪之类的其他透明物之前。
  const [above, aboveMaterial] = make(pos, new Float32Array(total), true, 0);
  const [reflected, reflectedMaterial] = make(mPos, mirror, true, 0);
  h.onTick(() => {
    aboveMaterial.uniforms.uViewportHeight.value = drawingBuffer.y;
    reflectedMaterial.uniforms.uViewportHeight.value = drawingBuffer.y;
  });
  return [above, reflected];
}

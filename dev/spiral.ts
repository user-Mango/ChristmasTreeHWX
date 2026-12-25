// 螺旋构建与主角道具的预览页。
//   ?build=0..1 固定构建进度（默认 1） · ?genesis=0..1 固定片头中心星进度 · ?burst=秒 在该时刻触发爆发
import { AdditiveBlending, BufferAttribute, BufferGeometry, ConeGeometry, Group, Mesh, MeshBasicMaterial, Points, ShaderMaterial, Vector3 } from 'three';
import { BUILD_TIMELINE, branchPoint, TREE } from '../src/particles/treeShape';
import { EnergyCore } from '../src/particles/EnergyCore';
import { Ornaments } from '../src/particles/Ornaments';
import { SpiralBuilder } from '../src/particles/SpiralBuilder';
import { TreeStar } from '../src/particles/TreeStar';
import { GroundRings } from '../src/effects/GroundRings';
import { createHarness } from './kit';

const h = createHarness({ title: 'spiral build' });
const modules = { spiral: new SpiralBuilder(h.quality), star: new TreeStar(h.quality), ornaments: new Ornaments(h.quality), core: new EnergyCore(h.quality), rings: new GroundRings(h.quality) };
for (const module of Object.values(modules)) h.add(module.object3D);

// 占位：半透明的树形线框 + 枝层轮廓点，方便看光带与树的比例关系
const placeholder = new Group();
const cone = new Mesh(new ConeGeometry(TREE.baseRadius, TREE.topY - TREE.baseY, 24, 1, true), new MeshBasicMaterial({ color: 0x1b3358, wireframe: true, transparent: true, opacity: 0.22 }));
cone.position.y = (TREE.baseY + TREE.topY) / 2;
placeholder.add(cone);
const tips: number[] = [];
for (let tier = 0; tier < TREE.tiers; tier++) {
  for (let i = 0; i < 48; i++) {
    const p = branchPoint(tier, (i / 48) * Math.PI * 2, 1);
    tips.push(p.x, p.y, p.z);
  }
}
const tipGeometry = new BufferGeometry();
tipGeometry.setAttribute('position', new BufferAttribute(new Float32Array(tips), 3));
placeholder.add(
  new Points(
    tipGeometry,
    new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      uniforms: { uScale: { value: 500 } },
      vertexShader: 'uniform float uScale; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); gl_PointSize = clamp(0.03 * uScale / -mv.z, 1.0, 8.0); gl_Position = projectionMatrix * mv; }',
      fragmentShader: 'void main(){ float d = length(gl_PointCoord - 0.5); gl_FragColor = vec4(0.35, 0.6, 0.95, smoothstep(0.5, 0.0, d) * 0.5); }',
    }),
  ),
);
h.add(placeholder);

const params = h.params;
const buildParam = params.get('build');
const genesisParam = params.get('genesis');
const burstAt = params.has('burst') ? Number(params.get('burst')) : -1;

// 用 BUILD_TIMELINE 把树顶星 / 装饰物 / 地轨与构建进度联动，整体预览片头
const applyBuild = (build: number, genesis: number): void => {
  modules.spiral.setBuild(build);
  modules.core.setGenesis(genesis);
  modules.star.setIgnite((build - BUILD_TIMELINE.starIgnite[0]) / (BUILD_TIMELINE.starIgnite[1] - BUILD_TIMELINE.starIgnite[0]));
  modules.ornaments.setReveal((build - BUILD_TIMELINE.ornaments[0]) / (BUILD_TIMELINE.ornaments[1] - BUILD_TIMELINE.ornaments[0]));
  modules.rings.setReveal((build - BUILD_TIMELINE.rings[0]) / (BUILD_TIMELINE.rings[1] - BUILD_TIMELINE.rings[0]));
};

const fixedBuild = buildParam === null ? (genesisParam !== null ? 0 : 1) : Number(buildParam);
const fixedGenesis = genesisParam === null ? (fixedBuild >= 0.1 ? 1 : 0) : Number(genesisParam);
applyBuild(fixedBuild, fixedGenesis);
// 固定进度时把所有平滑量直接吸附到位，方便截图
if (buildParam !== null) for (let i = 0; i < 120; i++) for (const module of Object.values(modules)) module.update(1 / 60, i / 60);

let burstFired = false;
h.onTick((dt, t) => {
  if (burstAt >= 0 && !burstFired && t >= burstAt) {
    burstFired = true;
    const dir = new Vector3(0.3, 0.25, 0.9).normalize();
    modules.core.burst(dir);
    modules.rings.burst(dir);
    modules.star.pulse(1);
    modules.ornaments.pulse(1);
  }
  for (const module of Object.values(modules)) module.update(dt, t);
});

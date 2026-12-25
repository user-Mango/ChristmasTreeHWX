// 全场景预览（不含摄像头 / 手势）：按 App 的方式组装所有视觉模块，用来检查整体构图与片头。
//   ?skip        跳过片头        ?morph=0..1   固定形态        ?burst=秒  在该时刻爆发
//   ?build=0..1  固定构建进度    ?focus=序号   聚焦第 n 张照片
import '@fontsource/playfair-display/900.css';
import { Group, Vector3 } from 'three';
import { BuildDirector } from '../src/app/BuildDirector';
import { Ground } from '../src/effects/Ground';
import { GroundRings } from '../src/effects/GroundRings';
import { Mountains } from '../src/effects/Mountains';
import { Snowfall } from '../src/effects/Snowfall';
import { StarField } from '../src/effects/StarField';
import { AuroraSky } from '../src/effects/AuroraSky';
import { EnergyCore } from '../src/particles/EnergyCore';
import { Ornaments } from '../src/particles/Ornaments';
import { ParticleTree } from '../src/particles/ParticleTree';
import { SpiralBuilder } from '../src/particles/SpiralBuilder';
import { TreeStar } from '../src/particles/TreeStar';
import { PhotoManager } from '../src/photos/PhotoManager';
import { ParticleText } from '../src/text/ParticleText';
import { createHarness } from './kit';

const h = createHarness({ title: 'full scene' });
const q = h.quality;

const aurora = new AuroraSky(q);
const stars = new StarField(q);
const mountains = new Mountains(q);
const ground = new Ground(q);
const snow = new Snowfall(q);
const tree = new ParticleTree(q);
const spiral = new SpiralBuilder(q);
const ornaments = new Ornaments(q);
const core = new EnergyCore(q);
const star = new TreeStar(q);
const rings = new GroundRings(q);
const photos = new PhotoManager({ camera: h.camera });
const text = new ParticleText(h.camera, q);

const treeRoot = new Group();
treeRoot.add(tree.object3D, spiral.object3D, ornaments.object3D);
h.add(aurora.object3D, stars.object3D, mountains.object3D, ground.object3D, tree.reflection, treeRoot, rings.object3D, core.object3D, star.object3D, photos.object3D, snow.object3D, text.object3D);

const modules = [aurora, stars, mountains, ground, snow, tree, spiral, ornaments, core, star, rings, photos, text];

const director = new BuildDirector({ tree, spiral, star, ornaments, core, rings, text, photos });
void text.build();
void photos.loadDefaults();
director.play();

const params = h.params;
if (params.has('skip')) director.skip();
const morphParam = params.get('morph');
const buildParam = params.get('build');
const burstAt = params.has('burst') ? Number(params.get('burst')) : -1;
const focusIndex = params.get('focus');

const burstDirection = new Vector3(0, 0.3, 1).normalize();
tree.on('burstPeak', () => {
  rings.burst(burstDirection);
  photos.scatter(burstDirection);
  star.pulse(1);
  ornaments.pulse(1);
  ground.pulse(1);
  aurora.pulse(1);
  text.pulse(0.6);
  h.rig.shake(0.14);
});

let burstFired = false;
let focusFired = false;
h.onTick((dt, t) => {
  director.update(dt);
  if (morphParam !== null) tree.setMorphTarget(Number(morphParam));
  if (burstAt >= 0 && !burstFired && t >= burstAt) {
    burstFired = true;
    tree.burst(burstDirection);
    core.burst(burstDirection);
  }
  if (focusIndex !== null && !focusFired && t > 1.5) {
    focusFired = true;
    const card = photos.cards[Number(focusIndex)];
    if (card) photos.focus(card);
  }
  for (const module of modules) module.update(dt, t);
  if (buildParam !== null) {
    tree.setBuild(Number(buildParam));
    spiral.setBuild(Number(buildParam));
  }
  treeRoot.rotation.y += dt * 0.045;
});

// 调试句柄：用 probe 的 --eval 读取各模块状态
(Object as unknown as { assign: (target: object, source: object) => object }).assign(window, {
  __scene: {
    tree,
    photos,
    text,
    director,
    spiral,
    core,
    star,
    rings,
    aurora,
    state: () => ({
      intro: director.isPlaying ? 'playing' : 'done',
      cards: photos.cards.map((card) => ({ id: card.id, state: card.state, pos: card.object3D.position.toArray().map((n) => +n.toFixed(2)), visible: card.object3D.visible })),
      photoRootVisible: photos.object3D.visible,
      textParticles: text.particleCount,
      textReveal: +text.reveal.toFixed(2),
      build: +tree.build.toFixed(3),
    }),
  },
});

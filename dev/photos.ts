/**
 * 照片卡片预览页。
 *
 * 加载顺序很关键：先停掉 harness 的实时循环 → 生成贴图 → 时钟归零 → 自己快进 ?t= 秒。
 * kit 的 createHarness 返回前会按 ?t= 快进一次，但那时卡片还不存在；这里接管快进，
 * 保证 ?t= 截到的是「卡片出现之后第 N 秒」，任何时刻都能复现。
 *
 * URL 参数：
 *   ?t=秒         从 reveal 开始快进（由本页接管）
 *   &hold=1       快进后冻结在这一帧（只渲染一帧，用于截取精确时刻）
 *   &focus=1      第 1 秒聚焦第一张
 *   &scatter=1    第 1 秒触发一次爆发（&scatterAt=秒 可改触发时刻）
 *   &upload=N     开场就模拟上传 N 张测试图（走 addFiles 的真实路径）
 *   &demo=grab    自动演示：移到卡片上 → 抓取 → 跟随 → 松手（&card=N 选卡片）
 *   &demo=hover   自动演示：悬停在某张卡片上
 *   &flat=1        不进三维：平铺显示 6 张拍立得贴图（&only=N 只看第 N 张，放大看细节）
 *   &art=1         不进三维：平铺显示 6 张原始画作
 *   &early=1       复现正式集成的时序：reveal() 先于默认卡片就绪被调用
 *   &doubleReveal=1  重复触发 reveal()（飞出前一次、飞行途中一次），不应打断飞行中的卡片
 *   其余（q / cam / orbit）见 dev/kit.ts
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  DoubleSide,
  Group,
  LineBasicMaterial,
  LineLoop,
  Mesh,
  SRGBColorSpace,
  ShaderMaterial,
  Sprite,
  SpriteMaterial,
  Vector3,
} from 'three';
import { clamp, damp, easeInOutCubic, lerp, mulberry32, TAU } from '../src/core/math';
import { PALETTE } from '../src/core/palette';
import { TREE, envelopeRadius, treeHeight } from '../src/particles/treeShape';
import type { PhotoCard } from '../src/photos/PhotoCard';
import { DEFAULT_ARTWORKS, renderArtwork } from '../src/photos/defaultArtwork';
import { PhotoManager } from '../src/photos/PhotoManager';
import { composePolaroid, ensureCaptionFont } from '../src/photos/polaroidTexture';
import { PointerControls } from '../src/scene/PointerControls';
import { createHarness, type Harness } from './kit';

const params = new URLSearchParams(location.search);

const CONE_VERTEX = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  varying float vHeight;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    vHeight = uv.y;
    gl_Position = projectionMatrix * mv;
  }
`;

/** 树冠占位：几乎透明的加色圆锥，只在轮廓边缘（菲涅尔）亮一点，给卡片一个参照又不抢戏 */
const CONE_FRAGMENT = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  varying float vHeight;
  void main() {
    float fresnel = pow(1.0 - abs(dot(vNormal, vView)), 2.4);
    vec3 base = vec3(0.004, 0.016, 0.034) * (0.35 + 0.65 * vHeight);
    gl_FragColor = vec4(base + vec3(0.12, 0.32, 0.56) * fresnel * 0.26, 1.0);
  }
`;

/** 径向渐变的小贴图（树顶的光点用） */
function glowTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,255,255,0.55)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.12)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** 树的占位：半透明圆锥 + 分层轮廓线 + 发光的树顶 */
function createPlaceholderTree(): Group {
  const group = new Group();
  group.name = 'placeholder-tree';

  const coneHeight = TREE.topY - TREE.baseY;
  const cone = new Mesh(
    new ConeGeometry(TREE.baseRadius, coneHeight, 64, 1, true),
    new ShaderMaterial({
      vertexShader: CONE_VERTEX,
      fragmentShader: CONE_FRAGMENT,
      transparent: true,
      blending: AdditiveBlending,
      depthWrite: false,
      side: DoubleSide,
    }),
  );
  cone.position.y = TREE.baseY + coneHeight / 2;
  group.add(cone);

  // 每一层枝层外缘的一圈细线：与真实树形的「台阶」轮廓一致
  for (let i = 0; i <= TREE.tiers; i++) {
    const h = i / TREE.tiers;
    const radius = envelopeRadius(h);
    const y = treeHeight(h);
    const points: number[] = [];
    for (let k = 0; k < 96; k++) {
      const angle = (k / 96) * TAU;
      points.push(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(points), 3));
    const line = new LineLoop(
      geometry,
      new LineBasicMaterial({ color: PALETTE.iceBlue, transparent: true, opacity: i === 0 ? 0.3 : 0.11, depthWrite: false }),
    );
    group.add(line);
  }

  const star = new Sprite(
    new SpriteMaterial({
      map: glowTexture(),
      // 亮度超过 Bloom 阈值，树顶才会真的发光
      color: new Color(PALETTE.starWarm).multiplyScalar(1.5),
      blending: AdditiveBlending,
      depthWrite: false,
      transparent: true,
    }),
  );
  star.position.set(0, TREE.starY, 0);
  star.scale.setScalar(1.25);
  group.add(star);
  return group;
}

/**
 * createHarness 会在内部创建 PointerControls 但不把它交出来。
 * 预览页需要它的 onHover / capture 回调，所以只在 createHarness 执行的那一小段里给 attach 打个补丁记下实例。
 * 正式集成里由主控自己持有 controls，不存在这个问题。
 */
function createHarnessWithControls(options: Parameters<typeof createHarness>[0]): { h: Harness; controls: PointerControls } {
  let controls: PointerControls | null = null;
  const prototype = PointerControls.prototype;
  const original = prototype.attach;
  prototype.attach = function (this: PointerControls): void {
    controls = this;
    original.call(this);
  };
  const h = createHarness(options);
  prototype.attach = original;
  if (!controls) throw new Error('未能取得 PointerControls 实例');
  return { h, controls };
}

// ---------------------------------------------------------------------------
// 模拟上传用的测试图（三种画幅：横图、竖图、方图，检查 cover 裁切与文件名处理）
// ---------------------------------------------------------------------------

interface TestShot {
  name: string;
  width: number;
  height: number;
  paint: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
}

function silhouetteRidge(ctx: CanvasRenderingContext2D, w: number, h: number, base: number, amp: number, waves: number, phase: number): void {
  ctx.beginPath();
  ctx.moveTo(0, h);
  for (let x = 0; x <= w; x += 8) {
    ctx.lineTo(x, h * base - h * amp * (0.5 + 0.5 * Math.sin((x / w) * Math.PI * waves + phase)));
  }
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fill();
}

function silhouettePine(ctx: CanvasRenderingContext2D, x: number, baseY: number, height: number, width: number, tiers: number): void {
  ctx.beginPath();
  for (let k = 0; k < tiers; k++) {
    const yTop = baseY - height * (1 - (k / tiers) * 0.85);
    const yBottom = baseY - height * (1 - ((k + 1) / tiers) * 0.85);
    const halfWidth = width * 0.5 * (0.2 + 0.8 * ((k + 1) / tiers));
    ctx.moveTo(x, yTop);
    ctx.lineTo(x + halfWidth, yBottom);
    ctx.lineTo(x - halfWidth, yBottom);
    ctx.closePath();
  }
  ctx.fill();
}

const TEST_SHOTS: TestShot[] = [
  {
    name: 'Golden Hour.jpg',
    width: 1600,
    height: 900,
    paint: (ctx, w, h) => {
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.8);
      sky.addColorStop(0, '#2b2350');
      sky.addColorStop(0.45, '#8a4a78');
      sky.addColorStop(0.78, '#f08a5a');
      sky.addColorStop(1, '#ffd08a');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);
      const sun = ctx.createRadialGradient(w * 0.62, h * 0.56, 0, w * 0.62, h * 0.56, h * 0.32);
      sun.addColorStop(0, 'rgba(255,244,214,1)');
      sun.addColorStop(0.12, 'rgba(255,236,190,0.95)');
      sun.addColorStop(1, 'rgba(255,190,120,0)');
      ctx.fillStyle = sun;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#1c1530';
      silhouetteRidge(ctx, w, h, 0.58, 0.05, 3, 0);
      ctx.fillStyle = '#120e22';
      silhouetteRidge(ctx, w, h, 0.66, 0.08, 2, 1.7);
      ctx.fillStyle = '#08060f';
      silhouetteRidge(ctx, w, h, 0.76, 0.04, 4, 3.1);
      const snow = ctx.createLinearGradient(0, h * 0.8, 0, h);
      snow.addColorStop(0, '#3a2a44');
      snow.addColorStop(1, '#140f1c');
      ctx.fillStyle = snow;
      ctx.fillRect(0, h * 0.8, w, h * 0.2);
    },
  },
  {
    name: 'Tall Pines.jpg',
    width: 900,
    height: 1600,
    paint: (ctx, w, h) => {
      const sky = ctx.createLinearGradient(0, 0, 0, h);
      sky.addColorStop(0, '#050b1e');
      sky.addColorStop(0.55, '#12305c');
      sky.addColorStop(1, '#2a5680');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);
      const rng = mulberry32(11);
      ctx.fillStyle = 'rgba(226,238,255,0.8)';
      for (let i = 0; i < 140; i++) {
        ctx.beginPath();
        ctx.arc(rng() * w, rng() * h * 0.75, 0.6 + rng() * 1.6, 0, TAU);
        ctx.fill();
      }
      const snow = ctx.createLinearGradient(0, h * 0.8, 0, h);
      snow.addColorStop(0, '#a9bfd9');
      snow.addColorStop(1, '#eef4fc');
      ctx.fillStyle = snow;
      ctx.fillRect(0, h * 0.8, w, h * 0.2);
      ctx.fillStyle = '#050a16';
      silhouettePine(ctx, w * 0.26, h * 0.85, h * 0.5, w * 0.36, 8);
      silhouettePine(ctx, w * 0.56, h * 0.84, h * 0.62, w * 0.42, 9);
      silhouettePine(ctx, w * 0.83, h * 0.86, h * 0.4, w * 0.3, 7);
    },
  },
  {
    name: '微信图片_20261224_183022.png',
    width: 1000,
    height: 1000,
    paint: (ctx, w, h) => {
      const back = ctx.createRadialGradient(w * 0.4, h * 0.32, 0, w * 0.5, h * 0.5, w * 0.8);
      back.addColorStop(0, '#2a1f3a');
      back.addColorStop(1, '#0a0712');
      ctx.fillStyle = back;
      ctx.fillRect(0, 0, w, h);
      const rng = mulberry32(23);
      for (let i = 0; i < 16; i++) {
        ctx.fillStyle = `rgba(255,196,110,${0.05 + rng() * 0.1})`;
        ctx.beginPath();
        ctx.arc(rng() * w, rng() * h, 10 + rng() * 40, 0, TAU);
        ctx.fill();
      }
      const balls: Array<[number, number, number, string, string]> = [
        [0.36, 0.52, 0.17, '#ff7a86', '#8c0f22'],
        [0.62, 0.64, 0.14, '#ffe08a', '#9a6a12'],
        [0.53, 0.33, 0.1, '#a8ecff', '#1f6f9a'],
      ];
      for (const [cx, cy, r, light, dark] of balls) {
        ctx.strokeStyle = '#d9b45a';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(cx * w, cy * h - r * w * 1.9);
        ctx.quadraticCurveTo(cx * w + 40, cy * h - r * w * 1.2, cx * w, cy * h - r * w * 1.05);
        ctx.stroke();
        const g = ctx.createRadialGradient(cx * w - r * w * 0.38, cy * h - r * w * 0.4, r * w * 0.08, cx * w, cy * h, r * w);
        g.addColorStop(0, light);
        g.addColorStop(0.55, dark);
        g.addColorStop(1, '#05030a');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(cx * w, cy * h, r * w, 0, TAU);
        ctx.fill();
        ctx.fillStyle = '#e2c070';
        ctx.fillRect(cx * w - r * w * 0.16, cy * h - r * w * 1.12, r * w * 0.32, r * w * 0.22);
      }
    },
  },
];

function renderTestShot(shot: TestShot): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = shot.width;
  canvas.height = shot.height;
  const ctx = canvas.getContext('2d');
  if (ctx) shot.paint(ctx, shot.width, shot.height);
  return canvas;
}

/** 模拟上传：canvas → Blob → File，然后走 addFiles 的真实路径 */
async function simulateUpload(photos: PhotoManager, count: number): Promise<void> {
  const files: File[] = [];
  for (let i = 0; i < count; i++) {
    const shot = TEST_SHOTS[i % TEST_SHOTS.length];
    const blob = await new Promise<Blob | null>((resolve) => renderTestShot(shot).toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) continue;
    const name = i < TEST_SHOTS.length ? shot.name : shot.name.replace(/(\.[^.]+)$/, ` ${i + 1}$1`);
    files.push(new File([blob], name, { type: 'image/jpeg', lastModified: new Date(2026, 11, 22, 18, 30).getTime() }));
  }
  await photos.addFiles(files);
}

// ---------------------------------------------------------------------------
// 平铺检查（不进三维）
// ---------------------------------------------------------------------------

async function showFlat(): Promise<void> {
  await ensureCaptionFont();
  const artOnly = params.get('art') === '1';
  const only = Math.floor(Number(params.get('only') ?? 0));
  // ?only=N（1～6）：只看第 N 张并放大；其余情况平铺全部六张
  const single = !artOnly && only >= 1 && only <= DEFAULT_ARTWORKS.length ? only : 0;

  const wrap = document.createElement('div');
  wrap.id = 'dev-flat';
  if (single) wrap.classList.add('single');
  for (let i = 0; i < DEFAULT_ARTWORKS.length; i++) {
    if (single && i !== single - 1) continue;
    const artwork = DEFAULT_ARTWORKS[i];
    const source = renderArtwork(artwork);
    // 种子与 PhotoManager.loadDefaults 保持一致，看到的就是卡片上实际用的贴图
    const canvas = artOnly ? source : composePolaroid(source, { caption: artwork.caption, date: artwork.date, seed: 0x5eed + i * 97 });
    wrap.append(canvas);
  }
  document.body.replaceChildren(wrap);
}

// ---------------------------------------------------------------------------
// 三维预览
// ---------------------------------------------------------------------------

async function runScene(): Promise<void> {
  const { h, controls } = createHarnessWithControls({ title: 'photos · 拍立得卡片' });
  // ① 先停掉实时循环并归零时钟：卡片就绪之后再自己快进
  h.loop.stop();
  h.loop.elapsed = 0;
  const canvas = h.renderer.domElement;

  const photos = new PhotoManager({ camera: h.camera });
  h.add(photos.object3D, createPlaceholderTree());

  // ---- 状态行与事件日志 ----
  const stateEl = document.createElement('div');
  stateEl.id = 'dev-state';
  document.body.append(stateEl);
  const log: Array<{ t: number; text: string }> = [];
  const note = (text: string): void => {
    log.push({ t: h.loop.elapsed, text });
    if (log.length > 6) log.shift();
  };
  photos.on('focus', (card) => note(`focus → ${card?.label ?? '-'}`));
  photos.on('unfocus', (card) => note(`unfocus ${card?.label ?? '-'}`));
  photos.on('grab', (card) => note(`grab → ${card?.label ?? '-'}`));
  photos.on('release', (card) => note(`release ${card?.label ?? '-'}`));
  photos.on('cardsChanged', (card) => note(`cardsChanged：共 ${photos.cards.length} 张，最新 ${card?.label ?? '-'}`));

  // ---- 鼠标 / 触摸备用交互（正式集成时主控照这个写法接 PointerControls 即可）----
  let pressed: PhotoCard | null = null;
  let pressX = 0;
  let pressY = 0;
  let pressMoved = false;
  /** 与 PointerControls 判定「轻点」相同的阈值（归一化屏幕坐标） */
  const TAP_SLOP = 0.012;

  controls.onHover = (point) => {
    const card = photos.pick(point.x, point.y);
    photos.setHovered(card);
    canvas.style.cursor = card ? 'pointer' : photos.focused ? 'zoom-out' : '';
  };

  controls.capture = (point, phase) => {
    if (phase === 'start') {
      const card = photos.pick(point.x, point.y);
      // 展示状态下按在照片本身上：不拦截（既不拖走，也不因为轻点而合上）
      if (!card || card.state === 'focused') return false;
      pressed = card;
      pressX = point.x;
      pressY = point.y;
      pressMoved = false;
      photos.grab(card, point.x, point.y);
      canvas.style.cursor = 'grabbing';
      return true;
    }
    if (!pressed) return false;
    photos.dragTo(point.x, point.y);
    if (Math.hypot(point.x - pressX, point.y - pressY) > TAP_SLOP) pressMoved = true;
    if (phase === 'end') {
      // 几乎没拖动就抬起 → 进入展示；拖动了 → 松手飞回轨道
      if (pressMoved) photos.release();
      else photos.focus(pressed);
      pressed = null;
      photos.setHovered(photos.pick(point.x, point.y));
      canvas.style.cursor = '';
    }
    return true;
  };

  controls.onTap = (point) => {
    // 展示中：点空白处合上照片
    if (photos.focused && !photos.pick(point.x, point.y)) photos.unfocus();
  };

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') photos.unfocus();
  });

  // ---- 景深焦距：聚焦时推到卡片所在的距离，否则跟随相机到树的距离（阻尼过渡，不突变）----
  let focusDistance = h.rig.distance;
  const updateFocusDistance = (dt: number): void => {
    const target = photos.focused ? photos.focusDistance : h.rig.distance;
    focusDistance = damp(focusDistance, target, 7, dt);
    h.manager.setFocusDistance(focusDistance);
  };

  // ---- 脚本化的演示（按时间轴触发，?t= 快进时同样生效）----
  const cues: Array<{ at: number; done: boolean; run: () => void }> = [];
  const cue = (at: number, run: () => void): void => {
    cues.push({ at, done: false, run });
  };
  const demos: Array<(t: number) => void> = [];
  const screenCenter = (card: PhotoCard): { x: number; y: number } => {
    h.camera.updateMatrixWorld();
    const p = card.pose.position.clone().project(h.camera);
    return { x: p.x, y: p.y };
  };

  const startPointerDemo = (mode: 'grab' | 'hover', index: number): void => {
    if (mode === 'hover') {
      demos.push((t) => {
        const card = photos.cards[index];
        if (!card || t < 0.6) return;
        const center = screenCenter(card);
        photos.setHovered(photos.pick(center.x, center.y) ?? card);
      });
      return;
    }
    let phase: 'approach' | 'held' | 'done' = 'approach';
    let anchor = { x: 0, y: 0 };
    demos.push((t) => {
      const card = photos.cards[index];
      if (!card || phase === 'done' || t < 0.3) return;
      const center = screenCenter(card);
      if (phase === 'approach') {
        // 从卡片右上方斜着移过去，到位后捏住
        const k = easeInOutCubic(clamp((t - 0.3) / 0.6, 0, 1));
        const x = lerp(center.x + 0.4, center.x, k);
        const y = lerp(center.y + 0.3, center.y, k);
        photos.setHovered(photos.pick(x, y));
        if (t >= 0.95) {
          photos.grab(card, x, y);
          anchor = { x, y };
          phase = 'held';
        }
        return;
      }
      if (phase === 'held') {
        // 捏在手上：沿一条利萨茹曲线带着卡片走
        const u = t - 0.95;
        photos.dragTo(anchor.x + Math.sin(u * 1.3) * 0.3, anchor.y + Math.sin(u * 1.9 + 0.6) * 0.2);
      }
    });
    cue(4.4, () => {
      photos.release();
      phase = 'done';
    });
  };

  if (params.get('focus') === '1') cue(1.0, () => photos.focus(photos.cards[0]));
  if (params.get('scatter') === '1') {
    const at = Number(params.get('scatterAt') ?? 1);
    cue(Number.isFinite(at) ? at : 1, () => photos.scatter(new Vector3(0.2, 0.45, 1), 1));
  }
  const cardIndex = Math.max(0, Math.floor(Number(params.get('card') ?? 2)));
  const demo = params.get('demo');
  if (demo === 'grab') startPointerDemo('grab', cardIndex);
  else if (demo === 'hover') startPointerDemo('hover', cardIndex);

  h.onTick((dt, t) => {
    for (const item of cues) {
      if (!item.done && t >= item.at) {
        item.done = true;
        item.run();
      }
    }
    for (const demo of demos) demo(t);
    photos.update(dt, t);
    updateFocusDistance(dt);
  });

  // ---- 测试按钮 ----
  const bar = document.createElement('div');
  bar.id = 'dev-bar';
  const button = (label: string, onClick: () => void): void => {
    const element = document.createElement('button');
    element.textContent = label;
    element.addEventListener('click', onClick);
    bar.append(element);
  };
  button('重新 reveal', () => photos.reveal());
  button('scatter', () => photos.scatter(new Vector3(0.2, 0.45, 1), 1));
  button('focus 第一张', () => photos.focus(photos.cards[0]));
  button('unfocus', () => photos.unfocus());
  button('模拟上传 ×3', () => void simulateUpload(photos, 3));
  document.body.append(bar);

  // ---- 状态行（内容变了才写 DOM）----
  let lastText = '';
  const updateChrome = (): void => {
    const states = photos.cards.map((card) => `${card.label}:${card.state[0]}`).join('  ');
    const text = [
      `cards ${photos.cards.length}   focused ${photos.focused?.label ?? '-'}   grabbed ${photos.grabbed?.label ?? '-'}   t ${h.loop.elapsed.toFixed(2)}`,
      states,
      ...log.map((entry) => `${entry.t.toFixed(2)}s  ${entry.text}`),
    ].join('\n');
    if (text === lastText) return;
    lastText = text;
    stateEl.textContent = text;
  };
  h.onTick(() => updateChrome());

  // 调试句柄：probe --eval "window.__photos.snapshot()"
  // 每张卡片除世界坐标外，还给出轨道参数、到相机的距离、屏幕位置与在屏幕上的高度占比——判断布局与亮度时用数值，不靠肉眼
  const snapshot = () => {
    h.camera.updateMatrixWorld();
    const tanHalf = Math.tan(((h.camera.fov * Math.PI) / 360));
    return {
      t: Number(h.loop.elapsed.toFixed(2)),
      view: [innerWidth, innerHeight],
      cards: photos.cards.map((card) => {
        const projected = card.pose.position.clone().project(h.camera);
        const distance = card.pose.position.distanceTo(h.camera.position);
        return {
          id: card.id.replace('default-', ''),
          state: card.state,
          zoom: Number(card.zoom.toFixed(2)),
          pos: card.pose.position.toArray().map((n) => Number(n.toFixed(2))),
          orbit: {
            r: Number(card.orbit.radius.toFixed(2)),
            h: Number(card.orbit.height.toFixed(2)),
            angleDeg: Number(((card.orbit.angle * 180) / Math.PI).toFixed(1)),
            speed: Number(card.orbit.speed.toFixed(3)),
          },
          dist: Number(distance.toFixed(2)),
          screen: [Number(((projected.x + 1) / 2).toFixed(3)), Number(((1 - projected.y) / 2).toFixed(3))],
          screenHeightShare: Number((1.8 / (2 * distance * tanHalf)).toFixed(3)),
        };
      }),
      focused: photos.focused?.id ?? null,
      grabbed: photos.grabbed?.id ?? null,
      hovered: photos.hovered?.id ?? null,
      focusDistance: Number(photos.focusDistance.toFixed(2)),
      camera: h.camera.position.toArray().map((n) => Number(n.toFixed(2))),
      events: log.map((entry) => entry.text),
    };
  };

  /** 读取最终画面上若干像素的 RGB（坐标为 0..1，原点左上）。走的是与截图相同的路径：重渲染一帧 → 导出 → 2D 画布取像素 */
  const sample = async (points: Array<[number, number]>): Promise<Array<[number, number, number]>> => {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('画面导出失败'));
      image.src = h.manager.capture();
    });
    const plane = document.createElement('canvas');
    plane.width = image.width;
    plane.height = image.height;
    // 一次要读回很多个像素：声明 willReadFrequently，免得每读一个都回读一次显卡
    const ctx = plane.getContext('2d', { willReadFrequently: true });
    if (!ctx) return [];
    ctx.drawImage(image, 0, 0);
    return points.map(([x, y]) => {
      const pixel = ctx.getImageData(Math.round(x * (image.width - 1)), Math.round(y * (image.height - 1)), 1, 1).data;
      return [pixel[0], pixel[1], pixel[2]];
    });
  };
  (window as unknown as { __photos: unknown }).__photos = { manager: photos, harness: h, snapshot, sample };

  // ② 生成贴图（先出一帧背景，避免等待时全黑）
  h.manager.render(0);

  // &early=1 复现正式集成的时序：director.skip() 会在默认卡片生成之前就调用 reveal()（此时一张卡片都还没有）。
  // 正确的表现是：卡片随后就绪时自动从树心飞出，六张一张不少。
  const early = params.get('early') === '1';
  if (early) photos.reveal(0.35);
  await photos.loadDefaults();

  // ③ 相机位姿先同步一次（?cam= 才会立即生效），然后 reveal；?upload= 的新卡片与之同时从树心飞出
  h.rig.update(0);
  if (!early) photos.reveal();
  const upload = clamp(Math.floor(Number(params.get('upload') ?? 0)), 0, 12);
  if (upload > 0) await simulateUpload(photos, upload);

  // &doubleReveal=1：重复触发 reveal（一次在飞出之前、一次在飞行途中），飞行中的卡片不应被打断
  if (params.get('doubleReveal') === '1') {
    photos.reveal(0);
    cue(0.6, () => photos.reveal(0));
  }

  // ④ 自己快进 ?t= 秒：卡片动画从 reveal 那一刻起算
  const skip = Number(params.get('t') ?? 0);
  if (Number.isFinite(skip) && skip > 0) h.loop.advance(skip);

  if (params.get('hold') === '1') {
    // 冻结在这一帧：实时循环不再启动，只渲染一次
    updateChrome();
    h.manager.render(h.loop.elapsed);
    const info = h.renderer.info.render;
    const hud = document.getElementById('dev-hud');
    if (hud) {
      hud.textContent = [
        `photos (hold)  t ${h.loop.elapsed.toFixed(2)}s  ${h.quality.tier}`,
        `draw ${info.calls}  tris ${info.triangles}  像素比 ${h.renderer.getPixelRatio().toFixed(2)}`,
        String((window as unknown as { __glRenderer?: string }).__glRenderer ?? '').slice(0, 56),
      ].join('\n');
    }
    return;
  }
  h.loop.start();
}

// ---------------------------------------------------------------------------

try {
  if (params.has('flat') || params.has('art') || params.has('only')) await showFlat();
  else await runScene();
} catch (error) {
  console.error(error);
  // 把错误直接显示在页面上：无头截图时也能看到
  const box = document.createElement('div');
  box.id = 'dev-error';
  box.textContent = error instanceof Error ? (error.stack ?? error.message) : String(error);
  document.body.append(box);
}

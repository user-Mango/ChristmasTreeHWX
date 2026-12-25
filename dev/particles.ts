// 粒子树预览页：树 / 星河 / 爆发 / 构建 的独立自检环境（不进入正式构建）。
//
// URL 参数（kit 自带的 q / t / cam / orbit 之外）：
//   ?morph=0..1    设置目标形态并立即吸附到该值
//   &build=0..1    固定构建进度（默认 1）
//   &burst=秒      在该（虚拟）时刻触发一次爆发，方向 normalize(0.3, 0.25, 0.9)
//   &burstdir=x,y,z  覆盖爆发方向（例如 0.9,0.4,0 模拟在屏幕平面内挥动）
//   &freeze=1      模拟到 ?t 指定的时刻后定格（截图时精确停在某个爆发阶段）
//   &spin=弧度/秒  整树自转速度（通过父节点旋转，模拟集成方的 treeRoot），默认不转
//   &noground=1    不放地面面片
//   &nobloom=1     关闭 Bloom（诊断用：看粒子本身，不带辉光）
//   &nodof=1       关闭景深（诊断用）
//   &zoom=1        右上角叠一个「取景放大」：把某个世界点附近的画面最近邻放大 3 倍，
//                  用来看清单颗粒子（&zoomat=x,y,z 指定中心，默认是树的视觉中心；
//                  &zoompx=x,y 改为直接指定画布上的像素坐标，用来放大截图里看到的任意一处）
//   &stats=1       在最终管线（景深 + Bloom + 色调映射）之后读回画布做亮度统计，
//                  probe 用 --eval "window.__stats()" 读取：纯白占比 / 高光切掉占比 / 冷暖色比例
//   &comets=1      按 treeShape 的定义标出三条光带的彗星头部（品红 / 绿 / 黄的小球），
//                  核对粒子是否正好在彗星处浮现（正式场景里彗星由螺旋模块绘制，位置来自同一组常量）
//   &burst2=秒     再触发一次爆发（&burstdir2=x,y,z 指定方向），验证上一次被打断时的平滑交接
//   &motion=1      运动幅度：定格帧与「虚拟时间再推进 2 秒」的帧对比，统计亮点挪动了多少像素
//                  （配合 &freeze=1；probe 用 --eval "window.__motionStats()" 读取）
//
// 说明：kit 的 ?t= 快进发生在模块注册之前，不会调用模块的 update。所以这里用虚拟时间
// 从 (t - 6 秒) 一路模拟到当前时刻：形态插值的 damp 得以完全收敛，爆发也能对齐到指定阶段。
import { BackSide, Color, Group, Mesh, MeshBasicMaterial, PlaneGeometry, ShaderMaterial, SphereGeometry, Vector2, Vector3 } from 'three';
import { clamp } from '../src/core/math';
import { PALETTE } from '../src/core/palette';
import { ParticleTree } from '../src/particles/ParticleTree';
import { STRAND_SPAN, STRAND_START, TREE_CENTER, spiralPoint, strandCometT } from '../src/particles/treeShape';
import { createHarness } from './kit';

const params = new URLSearchParams(location.search);
const h = createHarness({ title: '粒子树 ParticleTree', bloom: params.get('nobloom') !== '1' });
h.manager.dof.enabled = params.get('nodof') !== '1';

const num = (key: string): number | null => {
  const raw = params.get(key);
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
};

const morph = num('morph');
const build = num('build');
const burstAt = num('burst');
const spin = num('spin') ?? 0;
const freeze = params.get('freeze') === '1';
const withGround = params.get('noground') !== '1';

// ---------------------------------------------------------------------------
// 临时的深色天空球 + 地面面片（正式环境由环境模块负责）
// ---------------------------------------------------------------------------

const sky = new Mesh(
  new SphereGeometry(300, 32, 16),
  new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: { uGround: { value: new Color(PALETTE.ground) } }, // 线性值：THREE.Color 把 sRGB 十六进制转成了线性
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uGround;
      varying vec3 vDir;
      void main() {
        // 线性 HDR 的深空。刻意做得比正式环境暗得多：这是粒子树的自检页，背景不能抢戏、
        // 也不能影响对颜色的判断。
        // 水平线以下直接用地面面片的颜色，以上从同样的颜色连续地过渡出去——
        // 否则天空与地面的交界处会出现一条接缝，在截图里像是一道与粒子无关的横线。
        float up = clamp(vDir.y, -1.0, 1.0);
        vec3 c = uGround;
        if (up > 0.0) {
          // 贴着水平线的一圈极淡的冷色，衬出树与地面的交界；再往上迅速回到近黑的深空
          float band = sin(min(up / 0.32, 1.0) * 3.14159265);
          c = mix(uGround, vec3(0.0032, 0.0090, 0.0270), band * band);
        }
        gl_FragColor = vec4(c, 1.0);
      }
    `,
  }),
);
sky.renderOrder = 0;
h.add(sky);

// 地面面片：深色、不写深度，画在倒影之前——倒影落在它上面，相当于映在一块深色的冰面上
// （与正式环境里 Ground 的设置一致：半透明、不写深度、renderOrder 比倒影小）
const ground = new Mesh(
  new PlaneGeometry(200, 200),
  new MeshBasicMaterial({ color: PALETTE.ground, transparent: true, opacity: 0.85, depthWrite: false }),
);
ground.rotation.x = -Math.PI / 2;
ground.renderOrder = 0.5; // 天空球 = 0，倒影 = 1，主粒子 = 3
if (withGround) h.add(ground);

// ---------------------------------------------------------------------------
// 粒子树
// ---------------------------------------------------------------------------

const tree = new ParticleTree(h.quality);
if (morph !== null) tree.setMorphTarget(morph);
if (build !== null) tree.setBuild(build);
// 挂法与正式集成保持一致：主粒子挂在一个负责自转的父节点下，倒影直接挂在场景里
const treeRoot = new Group();
treeRoot.add(tree.object3D);
h.add(tree.reflection, treeRoot);

const BURST_DIR = new Vector3(0.3, 0.25, 0.9).normalize(); // 任务指定的自检方向
const dirParam = (params.get('burstdir') ?? '').split(',').map(Number);
if (dirParam.length === 3 && dirParam.every(Number.isFinite)) BURST_DIR.set(dirParam[0], dirParam[1], dirParam[2]).normalize();
// 第二次爆发：默认朝另一个方向，两次喷流叠在一起时才看得出有没有跳变
const burst2At = num('burst2');
const BURST_DIR2 = new Vector3(-0.3, 0.5, 0.6).normalize();
const dir2Param = (params.get('burstdir2') ?? '').split(',').map(Number);
if (dir2Param.length === 3 && dir2Param.every(Number.isFinite)) BURST_DIR2.set(dir2Param[0], dir2Param[1], dir2Param[2]).normalize();

// 彗星标记：挂在 treeRoot 下，跟着整树一起自转
const COMET_COLORS = [0xff3090, 0x30ff70, 0xffe030]; // 品红 / 绿 / 黄：与粒子的任何颜色都不撞
const comets: Mesh[] = [];
if (params.get('comets') === '1') {
  const markerGeometry = new SphereGeometry(0.14, 12, 8);
  for (let s = 0; s < STRAND_START.length; s++) {
    const marker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: COMET_COLORS[s], depthTest: false, toneMapped: false }));
    marker.renderOrder = 10;
    comets.push(marker);
    treeRoot.add(marker);
  }
}
const WARMUP = 6; // damp(λ = 3.2) 在 6 秒后的残差约 5e-9，足以视为「已吸附」

let simTime = h.loop.elapsed - WARMUP; // 虚拟时间轴的起点；uTime 允许为负（着色器里都是周期函数）
let burstFired = false;
let burst2Fired = false;

/** 把虚拟时间推进到 until：所有状态只通过 ParticleTree 的公共 API 驱动 */
const step = (until: number): void => {
  let guard = 0;
  while (simTime < until && guard < 4000) {
    const dt = Math.min(1 / 60, until - simTime);
    simTime += dt;
    guard++;
    if (!burstFired && burstAt !== null && simTime >= burstAt) {
      burstFired = true;
      tree.burst(BURST_DIR);
    }
    if (!burst2Fired && burst2At !== null && simTime >= burst2At) {
      burst2Fired = true;
      tree.burst(BURST_DIR2);
    }
    tree.update(dt, simTime);
  }
  if (guard >= 4000) simTime = until;
};

// 状态条：截图时能直接读出当前形态 / 构建 / 爆发时刻
const status = document.createElement('div');
status.style.cssText =
  'position:fixed;left:12px;bottom:14px;z-index:50;color:rgba(220,236,255,.72);font:12px/1.5 ui-monospace,Consolas,monospace;pointer-events:none;white-space:pre';
document.body.append(status);

const onResize = (): void => tree.resize(window.innerWidth, window.innerHeight, h.renderer.getPixelRatio());
window.addEventListener('resize', onResize);
onResize();

let statusClock = 0;
let frozen = false;
h.onTick((dt, elapsed) => {
  // 定格模式：先把虚拟时间推进到当前时刻（含 ?t 的快进），之后不再推进
  if (!frozen) {
    step(elapsed);
    if (freeze) frozen = true;
  } else {
    // 定格期间仍以 dt = 0 调用 update：时间相关的状态纹丝不动，但只依赖变换的量
    // （爆发方向的世界 → 局部换算、倒影的镜像矩阵）要跟着自转继续刷新。
    // 否则 &spin= 下喷流会跟着树一起转走，看上去像爆发方向算错了。
    tree.update(0, simTime);
  }
  if (spin !== 0) treeRoot.rotation.y += dt * spin; // 模拟集成方通过父节点做整树自转
  tree.setFocusDistance(h.rig.distance); // 模拟集成方把对焦距离交给粒子系统
  // 彗星头部的位置与 treeShape.strandCometT / spiralPoint 完全一致；还没出发或已走完的不标
  for (let s = 0; s < comets.length; s++) {
    const progress = (tree.build - STRAND_START[s]) / STRAND_SPAN;
    comets[s].visible = progress > 0 && progress < 1;
    if (comets[s].visible) comets[s].position.copy(spiralPoint(s, strandCometT(s, tree.build)));
  }

  statusClock += dt;
  if (statusClock > 0.2) {
    statusClock = 0;
    const bt = tree.burstTime;
    status.textContent =
      `形态 ${tree.morph.toFixed(2)} / ${tree.build < 1 ? `构建 ${tree.build.toFixed(2)}` : '构建完成'}` +
      ` / 爆发 ${bt < 0 ? '无' : `${bt.toFixed(2)}s`} / 虚拟时间 ${simTime.toFixed(2)}s${freeze ? '（定格）' : ''}`;
  }
});

// 供 probe --eval 读取
Object.assign(window, {
  __tree: tree,
  __state: () => ({
    morph: tree.morph,
    build: tree.build,
    burstTime: tree.burstTime,
    simTime,
    count: tree.count,
    reflectionUniform: (tree.reflection.material as ShaderMaterial).uniforms.uReflection.value as number,
  }),
});

// ---------------------------------------------------------------------------
// 取景放大：把某个世界点附近的画面最近邻放大，用来检查单颗粒子分不分得清
// ---------------------------------------------------------------------------

if (params.get('zoom') === '1') {
  const ZOOM = 3;
  const SRC_W = 267;
  const SRC_H = 150;
  const at = (params.get('zoomat') ?? '').split(',').map(Number);
  const focus = at.length === 3 && at.every(Number.isFinite) ? new Vector3(at[0], at[1], at[2]) : TREE_CENTER.clone();
  // 指定了像素坐标时，把放大框的中心直接钉在这个像素上（否则按世界点投影）
  const pxParam = (params.get('zoompx') ?? '').split(',').map(Number);
  const pixelFocus = pxParam.length === 2 && pxParam.every(Number.isFinite) ? new Vector2(pxParam[0], pxParam[1]) : null;

  const box = document.createElement('canvas');
  box.width = SRC_W * ZOOM;
  box.height = SRC_H * ZOOM;
  box.style.cssText =
    'position:fixed;right:12px;top:12px;z-index:60;border:1px solid rgba(160,210,255,.4);background:#000;pointer-events:none';
  const label = document.createElement('div');
  label.textContent = pixelFocus
    ? `取景放大 ×${ZOOM}  像素 (${pixelFocus.x}, ${pixelFocus.y})`
    : `取景放大 ×${ZOOM}  中心 (${focus.x}, ${focus.y}, ${focus.z})`;
  label.style.cssText =
    'position:fixed;right:14px;top:14px;z-index:61;padding:2px 8px;border-radius:6px;background:rgba(0,0,0,.6);color:#9fc8ff;font:12px/1.5 ui-monospace,Consolas,monospace;pointer-events:none';
  document.body.append(box, label);
  const ctx = box.getContext('2d');

  // 必须在渲染之后的同一个任务里取像素：WebGL 画布一旦提交给合成器就被清空，
  // 所以这里包住 manager.render，而不是另排一个 requestAnimationFrame（那会落到下一帧，只取到黑图）
  const render = h.manager.render.bind(h.manager);
  h.manager.render = (elapsed = 0) => {
    render(elapsed);
    if (!ctx) return;
    const source = h.renderer.domElement;
    // 画布的像素尺寸可能含 devicePixelRatio：像素坐标按截图（CSS 像素）给出，这里换算过去
    const ratio = source.width / Math.max(1, source.clientWidth || source.width);
    let cx: number;
    let cy: number;
    if (pixelFocus) {
      cx = pixelFocus.x * ratio;
      cy = pixelFocus.y * ratio;
    } else {
      const ndc = focus.project(h.camera);
      cx = (ndc.x * 0.5 + 0.5) * source.width;
      cy = (-ndc.y * 0.5 + 0.5) * source.height;
    }
    const sx = clamp(cx - SRC_W / 2, 0, Math.max(0, source.width - SRC_W));
    const sy = clamp(cy - SRC_H / 2, 0, Math.max(0, source.height - SRC_H));
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, sx, sy, SRC_W, SRC_H, 0, 0, box.width, box.height);
  };
}

// ---------------------------------------------------------------------------
// 亮度统计：渲染之后的同一任务里读回画布（原因同上：画布一提交就被清空），
// 在「观众真正看到的」sRGB 图上数像素。肉眼在小图上很容易把「亮」看成「过曝」，
// 或者反过来把灰雾当成质感——这里给出可以逐轮比较的数字。
// ---------------------------------------------------------------------------
if (params.get('stats') === '1') {
  const statCanvas = document.createElement('canvas');
  const statCtx = statCanvas.getContext('2d', { willReadFrequently: true });
  const METRICS = ['white', 'blown', 'bright', 'meanLuma', 'cool', 'warm', 'neutral'] as const;
  type Metric = (typeof METRICS)[number];
  type RegionStats = Record<Metric, number>;
  let lastStats: { all: RegionStats; center: RegionStats } | null = null;
  let lastAt = -Infinity;

  const measure = (data: Uint8ClampedArray, w: number, x0: number, y0: number, rw: number, rh: number): RegionStats => {
    let n = 0;
    let white = 0;
    let blown = 0;
    let bright = 0;
    let sum = 0;
    let cool = 0;
    let warm = 0;
    let tinted = 0;
    // 隔行隔列采样：区域里的占比不受影响，计算量降到 1/4
    for (let y = Math.floor(y0); y < y0 + rh; y += 2) {
      for (let x = Math.floor(x0); x < x0 + rw; x += 2) {
        const i = (y * w + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        n++;
        sum += l;
        if (Math.min(r, g, b) >= 240) white++; // 三个通道都饱和：真正的「纯白」
        if (Math.max(r, g, b) >= 250) blown++; // 至少一个通道切掉：高光溢出
        if (l >= 204) bright++; // 亮度 0.8 以上
        // 只统计看得见颜色、又没有被推白的中等亮度像素：银白 / 冰蓝 / 金是否分得开
        if (l > 40 && l < 200) {
          tinted++;
          if (b > r + 14) cool++;
          else if (r > b + 14) warm++;
        }
      }
    }
    const pct = (v: number): number => +((v / n) * 100).toFixed(2);
    return {
      white: pct(white),
      blown: pct(blown),
      bright: pct(bright),
      meanLuma: +(sum / n / 255).toFixed(4),
      cool: tinted ? pct((cool / tinted) * n) : 0,
      warm: tinted ? pct((warm / tinted) * n) : 0,
      neutral: tinted ? pct(((tinted - cool - warm) / tinted) * n) : 0,
    };
  };

  // 同样要包住 manager.render
  const renderStats = h.manager.render.bind(h.manager);
  h.manager.render = (elapsed = 0) => {
    renderStats(elapsed);
    if (!statCtx) return;
    const source = h.renderer.domElement;
    if (statCanvas.width !== source.width || statCanvas.height !== source.height) {
      statCanvas.width = source.width;
      statCanvas.height = source.height;
    }
    const now = performance.now();
    if (now - lastAt < 600) return; // 每秒最多统计一次：整幅getImageData 不便宜，不能拖慢帧率读数
    lastAt = now;
    statCtx.drawImage(source, 0, 0);
    const { data } = statCtx.getImageData(0, 0, statCanvas.width, statCanvas.height);
    const w = statCanvas.width;
    const hgt = statCanvas.height;
    // 画面中央的「主体窗口」：树 / 星河 / 爆发的主体都在这里，不受四角天空的稀释
    const cx = Math.round(w * 0.2);
    const cy = Math.round(hgt * 0.15);
    lastStats = {
      all: measure(data, w, 0, 0, w, hgt),
      center: measure(data, w, cx, cy, Math.round(w * 0.6), Math.round(hgt * 0.75)),
    };
  };

  // 返回单行字符串：probe 的 EVAL 输出按对象会展开成多行，不便在日志里逐轮对比
  Object.assign(window, {
    __stats: (): string | null =>
      lastStats
        ? JSON.stringify({ ...lastStats, frame: [statCanvas.width, statCanvas.height] })
        : null,
  });
}

// ---------------------------------------------------------------------------
// 运动幅度：定格时刻抓一帧 A，把虚拟时间再推进 MOTION_STEP 秒后抓一帧 B，比较两帧里的亮点。
// 「持续流动 / 闪烁 / 漂浮」在静图上看不出来，只能靠对比：同一个亮点在 B 里还在原处（纹丝不动）、
// 挪了两三个像素（轻微流动）、还是附近根本没有亮点了（闪烁导致的出现与消失）。全凭肉眼很难判断
// 「动得太少」和「飘得太多」，这里给出分布。
// ---------------------------------------------------------------------------
if (params.get('motion') === '1' && freeze) {
  const MOTION_STEP = 2; // 秒
  const BRIGHT = 0.3; // sRGB 亮度阈值：细尘里的亮点与四芒星
  const SEARCH = 12; // 像素：超过这个距离还没找到亮点，视为「消失」
  const motionCanvas = document.createElement('canvas');
  const motionCtx = motionCanvas.getContext('2d', { willReadFrequently: true });
  let phase = 0;
  let frameA: Uint8ClampedArray | null = null;
  let motionStats: string | null = null;

  const luma = (data: Uint8ClampedArray, i: number): number => (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;

  const renderMotion = h.manager.render.bind(h.manager);
  h.manager.render = (elapsed = 0) => {
    renderMotion(elapsed);
    if (!motionCtx || phase >= 2) return;
    const source = h.renderer.domElement;
    if (motionCanvas.width !== source.width || motionCanvas.height !== source.height) {
      motionCanvas.width = source.width;
      motionCanvas.height = source.height;
    }
    motionCtx.drawImage(source, 0, 0);
    const { data } = motionCtx.getImageData(0, 0, motionCanvas.width, motionCanvas.height);
    if (phase === 0) {
      if (elapsed < 3.5) return; // 等页面和虚拟时间都稳定下来再抓第一帧
      frameA = data;
      phase = 1;
      // 立刻把虚拟时间推进 MOTION_STEP 秒；下一帧渲染出来的就是 B
      frozen = false;
      step(simTime + MOTION_STEP);
      frozen = true;
      return;
    }

    // ---- 比较 A 与 B ----
    const a = frameA as Uint8ClampedArray;
    const w = motionCanvas.width;
    const hgt = motionCanvas.height;
    const brightB = new Uint8Array(w * hgt);
    let countB = 0;
    for (let p = 0; p < w * hgt; p++) {
      if (luma(data, p * 4) > BRIGHT) {
        brightB[p] = 1;
        countB++;
      }
    }
    const distances: number[] = [];
    let countA = 0;
    let meanAbs = 0;
    for (let y = 0; y < hgt; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const p = y * w + x;
        const la = luma(a, p * 4);
        meanAbs += Math.abs(la - luma(data, p * 4));
        if (la <= BRIGHT) continue;
        countA++;
        // 在 B 里找最近的亮点（方形窗口内的逐点搜索）
        let best = SEARCH + 1;
        for (let dy = -SEARCH; dy <= SEARCH; dy += 2) {
          const yy = y + dy;
          if (yy < 0 || yy >= hgt) continue;
          for (let dx = -SEARCH; dx <= SEARCH; dx += 2) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            if (brightB[yy * w + xx]) {
              const d = Math.hypot(dx, dy);
              if (d < best) best = d;
            }
          }
        }
        distances.push(best);
      }
    }
    distances.sort((m, n) => m - n);
    const at = (q: number): number => distances[Math.min(distances.length - 1, Math.floor(distances.length * q))];
    const within = (r: number): number => +((distances.filter((d) => d <= r).length / Math.max(1, distances.length)) * 100).toFixed(1);
    motionStats = JSON.stringify({
      brightA: countA,
      brightB: countB,
      stepSeconds: MOTION_STEP,
      samePixel: within(1.5),
      within4px: within(4),
      within8px: within(8),
      gone: +(100 - within(SEARCH)).toFixed(1),
      medianPx: +at(0.5).toFixed(1),
      p90Px: +at(0.9).toFixed(1),
      meanAbsLumaDiff: +(meanAbs / ((hgt / 2) * (w / 2))).toFixed(4),
    });
    phase = 2;
  };

  Object.assign(window, { __motionStats: (): string | null => motionStats });
}

// ---------------------------------------------------------------------------
// 帧率汇总：kit 每 0.5 秒更新一次 window.__fps。这台机器的 GPU 是和其它并行任务共享的，
// 单个读数可能正好被别人拖低（同一个状态实测过 31 ~ 165），所以这里持续采样并给出
// 中位数与最大值——最大值对应机器安静的时刻，才是这个状态本身的开销。
// ---------------------------------------------------------------------------
{
  const samples: number[] = [];
  setInterval(() => {
    const value = (window as unknown as { __fps?: number }).__fps;
    if (typeof value === 'number' && value > 0) samples.push(value);
  }, 100);
  Object.assign(window, {
    __fpsSummary: (): string => {
      const sorted = [...samples].sort((a, b) => a - b);
      if (!sorted.length) return 'no samples';
      return JSON.stringify({
        samples: sorted.length,
        min: sorted[0],
        median: sorted[sorted.length >> 1],
        max: sorted[sorted.length - 1],
      });
    },
  });
}

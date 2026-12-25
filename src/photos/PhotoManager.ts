import { Euler, Group, Matrix4, Quaternion, Raycaster, Texture, Vector2, Vector3 } from 'three';
import type * as THREE from 'three';
import { TAU, clamp, clamp01, easeInCubic, easeInOutCubic, easeOutCubic, mulberry32, randomUnitVector, type Rng } from '../core/math';
import { PHOTO_LAYER } from '../core/layers';
import type { SceneModule } from '../core/types';
import { TREE, TREE_CENTER, envelopeRadius } from '../particles/treeShape';
import { DEFAULT_ARTWORKS, renderArtwork } from './defaultArtwork';
import { christmasWish } from './photoLibrary';
import { CARD_SIZE, PhotoCard, createPose, type Ease, type PhotoOrbit, type Pose } from './PhotoCard';
import { createPolaroidTexture, ensureCaptionFont } from './polaroidTexture';
import type { PhotoContext, PhotoEvent, PhotoState } from './types';

/**
 * 拍立得照片管理器：卡片绕着圣诞树缓慢公转，可以被捏住拖动、放大进入展示，
 * 也能从本地文件生成新卡片。
 *
 * 状态机（见 types.ts）：hidden → orbit ⇄ hover ⇄ grabbed ⇄ focused。
 * 每种状态都有一个「目标位姿」函数，卡片要么沿弧线补间过去（飞回 / 飞散 / 进出展示），
 * 要么阻尼跟随（轨道漂浮 / 跟手），于是所有切换都是连续的。
 */

/**
 * 两组轨道，按默认机位（相机在 +Z、略高于树腰，方位角 90° 为正前方）下卡片在屏幕上落的高度分成上下两条「带」：
 *   低位带：四张组成一个刚性的「十字」，相隔 90°，同速同向；
 *   高位带：两张正好相对（相差 180°），反向绕行。
 *
 * 为什么要分组、而不是六张各转各的：各转各的，开场排开的方位角十几秒后就散了，前面的卡片会正好叠在
 * 后面那张上把它整个挡住（实测过：t = 5s 时六张里有两张看不见）。同一张卡片绕到前面和绕到后面时，
 * 在屏幕上的高低会差 0.2–0.3（相机俯视，近低远高），所以「世界坐标里差多少高度」并不能保证屏幕上不重叠，
 * 下面的数值是按屏幕位置逐点核过的：
 *   - 两条带在屏幕上不重叠：低位带最靠上的是绕到树后面的那张（约 0.48），高位带最靠下的是绕到树正前方的
 *     那张（约 0.50），两组无论怎么相对转动都碰不到一起；
 *   - 低位十字自身不互遮：相邻的两张总是一前一后，近的那张在屏幕上明显更低；
 *   - 相对的两张横向位置总是相反，除非都落在视轴上，而那时后面那张本来就在树后面。
 * 相位排过：开场时是一个左右对称的 X——前面左右各一张大的，后面左右各一张小的夹着树；高位两张在左右上方。
 * 角速度 0.075 与 −0.06 rad/s，一顺一逆。高度 2.6–6.0：树冠的中上部（5.75 / 6.0）有卡片。
 */
const BANDS = [
  { radius: 5.4, heights: [2.6, 2.75, 2.7, 2.85], speed: 0.075, phase: Math.PI / 4, step: Math.PI / 2 },
  { radius: 6.4, heights: [5.75, 6.0], speed: -0.06, phase: 0.175, step: Math.PI },
] as const;

/** 各过渡的时长（秒） */
const DURATION = { reveal: 1.6, launch: 1.3, release: 0.9, focus: 0.85, unfocus: 0.95, retire: 0.45 } as const;

/** 抓取时沿视线朝相机抬起的距离 */
const LIFT = 1.5;

/** 缩放阈值：展示态 / 抓取态各自的范围与自动触发点 */
const ZOOM = { focusMin: 0.8, focusMax: 3.2, focusClose: 0.95, grabMin: 0.6, grabMax: 2.2, grabFocus: 1.45, grabDrop: 0.7 } as const;

/** 展示态：卡片高度占视口高度的比例，以及宽度占比的上限（竖屏时由后者决定距离） */
const FOCUS = { heightShare: 0.6, widthShare: 0.82 } as const;

/** 爆发：推开与回落的总时长、推开所用的时间占比、推出的距离范围 */
const SCATTER = { duration: 1.5, pushShare: 0.2, distanceMin: 3, distanceMax: 6, spin: 0.85 } as const;

/** 低位带的序号：上传的卡片也都插到这一带里 */
const LOW_BAND = 0;

/**
 * 判「被树挡住」用的采样点（卡片面上的归一化坐标）：中心、四角、四边中点。
 * 至少 COVER_LIMIT 个被挡才算整张看不见——只露出一角的卡片仍然看得见、也可以抓。
 */
const COVER_SAMPLES: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [-0.5, -0.5],
  [0.5, -0.5],
  [-0.5, 0.5],
  [0.5, 0.5],
  [-0.5, 0],
  [0.5, 0],
  [0, -0.5],
  [0, 0.5],
];
const COVER_LIMIT = 8;
/** 判遮挡时把树冠轮廓收一点：贴着树冠边缘的卡片其实还看得见，不该当成被挡住 */
const COVER_SHRINK = 0.9;

/**
 * 从 from 到 to 的连线是否穿过树冠。树是粒子堆出来的，没有实体表面，这里拿它的旋转包络
 * （treeShape.envelopeRadius，以树的中轴为中心）当实心体来近似：连线上一旦有点落进包络体内就算挡住。
 * 做法是只取连线落在树高范围内的那一段，沿线采样逐点判断——连线与包络体的解析求交要处理
 * 各种退化情形，而这里每次拾取只算几十个点，采样足够。
 */
function lineCovered(from: Vector3, to: Vector3): boolean {
  const dy = to.y - from.y;
  let t0 = 0;
  let t1 = 1;
  if (Math.abs(dy) > 1e-6) {
    const a = (TREE.baseY - from.y) / dy;
    const b = (TREE.topY - from.y) / dy;
    t0 = Math.max(0, Math.min(a, b));
    t1 = Math.min(1, Math.max(a, b));
  } else if (from.y < TREE.baseY || from.y > TREE.topY) {
    return false;
  }
  if (t0 > t1) return false;
  const steps = 32;
  const span = TREE.topY - TREE.baseY;
  for (let i = 0; i <= steps; i++) {
    const t = t0 + ((t1 - t0) * i) / steps;
    const y = from.y + dy * t;
    const h = clamp01((y - TREE.baseY) / span);
    const x = from.x + (to.x - from.x) * t;
    const z = from.z + (to.z - from.z) * t;
    if (Math.hypot(x, z) < envelopeRadius(h) * COVER_SHRINK) return true;
  }
  return false;
}

type PhotoEventListener = (card: PhotoCard | null) => void;

/** 让出一次主线程：耗时的一批工作拆到多帧里做，不卡住正在播放的片头 */
function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

interface ScatterState {
  time: number;
  duration: number;
  dir: Vector3;
  distance: number;
  axis: Vector3;
  spin: number;
}

interface Retired {
  card: PhotoCard;
  time: number;
  fromPosition: Vector3;
  fromQuaternion: Quaternion;
  fromScale: number;
}

export class PhotoManager implements SceneModule {
  readonly object3D = new Group();

  private readonly list: PhotoCard[] = [];
  private readonly camera: THREE.PerspectiveCamera;
  private readonly maxCards: number;
  private readonly raycaster = new Raycaster();
  private readonly listeners = new Map<PhotoEvent, Set<PhotoEventListener>>();
  private readonly scatters = new Map<PhotoCard, ScatterState>();
  /** 正在从树心飞向轨道的卡片（补间途中，含等待错峰的延迟） */
  private readonly launching = new Set<PhotoCard>();
  private readonly retiring: Retired[] = [];
  /** 管理器自己的时钟：reveal() / grab() 在两帧之间调用时也要能算出目标位姿 */
  private clock = 0;
  private readonly rng = mulberry32(0x51ed2026);
  private defaultsLoaded = false;
  /** dispose() 已调用：还在 await 的异步流程据此收尾，不再往场景里加东西 */
  private disposed = false;
  /** reveal() 至少被调用过一次 */
  private revealRequested = false;
  private serial = 0;
  private revealCount = 0;
  private focusCard: PhotoCard | null = null;
  private grabCard: PhotoCard | null = null;
  /** 抓取瞬间卡片沿视轴的深度 */
  private grabDepth = 6;
  private readonly grabOffset = new Vector2();
  private readonly pointer = new Vector2();
  private readonly pointerVel = new Vector2();
  private readonly prevPointer = new Vector2();

  /** 视口尺寸，由集成方在 resize() 里告知；展示距离用它算宽高比 */
  readonly viewport = { width: 0, height: 0, pixelRatio: 1 };

  // 每帧复用的临时对象，避免产生垃圾
  private readonly target: Pose = createPose();
  private readonly invMatrix = new Matrix4();
  private readonly parentQuatInv = new Quaternion();
  private readonly forward = new Vector3();
  private readonly v1 = new Vector3();
  private readonly v2 = new Vector3();
  private readonly q1 = new Quaternion();
  private readonly euler = new Euler();
  private readonly ndc = new Vector2();
  /** 卡片中心投影到屏幕上的位置（抓取时用来记录捏合点相对卡片的偏移） */
  private readonly ndcCenter = new Vector3();
  private readonly scaleScratch = new Vector3();
  /** 判遮挡时复用的临时点 */
  private readonly coverPoint = new Vector3();
  private readonly camPos = new Vector3();

  constructor(context: PhotoContext) {
    this.camera = context.camera;
    this.maxCards = Math.max(1, Math.floor(context.maxCards ?? 10));
    this.object3D.name = 'photo-manager';
  }

  get cards(): readonly PhotoCard[] {
    return this.list;
  }

  /** dispose() 之后不再接受异步加入的卡片（本地照片库加载会用到） */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** 处于独立展示状态的那张 */
  get focused(): PhotoCard | null {
    return this.focusCard;
  }

  /** 正被捏住 / 拖住的那张 */
  get grabbed(): PhotoCard | null {
    return this.grabCard;
  }

  get hovered(): PhotoCard | null {
    return this.list.find((card) => card.state === 'hover') ?? null;
  }

  /** 有卡片被展示或被捏住：双手缩放应该作用在卡片上，而不是整个场景 */
  hasSelection(): boolean {
    return this.focusCard !== null || this.grabCard !== null;
  }

  // -------------------------------------------------------------------------
  // 生成卡片
  // -------------------------------------------------------------------------

  /**
   * 生成 6 张默认卡片（初始为隐藏，等待 reveal()）。可重复调用：已经生成过就什么都不做。
   *
   * 六张贴图全部合成完之后才一次性登记卡片。集成方把「cards.length > 0」当作默认卡片就绪的信号
   * 并据此触发 reveal()——如果中途先冒出半批，其余的就会被那次 reveal 漏掉，永远留在隐藏状态。
   */
  async loadDefaults(): Promise<void> {
    if (this.defaultsLoaded) return;
    // 先置位再 await：并发的第二次调用会直接返回，不会生成两批
    this.defaultsLoaded = true;
    await ensureCaptionFont();
    const fronts: Texture[] = [];
    for (let i = 0; i < DEFAULT_ARTWORKS.length; i++) {
      const art = DEFAULT_ARTWORKS[i];
      fronts.push(createPolaroidTexture(renderArtwork(art), { caption: christmasWish(this.serial + i), date: art.date, seed: 0x5eed + i * 97 }));
      // 每张之间让出一次主线程：合成贴图加颗粒要几十毫秒，连着做会卡住正在播放的片头
      await yieldToMain();
      if (this.disposed) {
        // 等待期间页面已经卸载：把合成好的贴图放掉
        for (const front of fronts) front.dispose();
        return;
      }
    }
    const rng = this.rng;
    let last: PhotoCard | null = null;
    for (let i = 0; i < DEFAULT_ARTWORKS.length; i++) {
      const art = DEFAULT_ARTWORKS[i];
      const card = new PhotoCard({ id: `default-${art.id}`, label: art.caption, source: 'default', front: fronts[i] }, this.assignOrbit(this.serial++), this.camera);
      this.mount(card);
      last = card;
      // 集成方已经触发过 reveal()（例如片头被跳过时默认卡片才姗姗来迟）：直接飞出去，不被那次 reveal 漏掉
      if (this.revealRequested) this.launch(card, i * 0.045, DURATION.reveal, rng);
    }
    this.emit('cardsChanged', last);
  }

  /**
   * 本地照片上传：解码 JPG / PNG / WebP，生成新卡片并从树心飞出。
   * 超过上限时替换最旧的上传卡片；解不出的一律跳过，不让一张坏文件打断整批。
   */
  async addFiles(files: File[] | FileList): Promise<PhotoCard[]> {
    const items: File[] = Array.isArray(files) ? files : Array.from(files);
    const added: PhotoCard[] = [];
    for (const file of items) {
      // 类型未知（空字符串）的也试一下，解不出来会在下面被跳过
      if (file.type && !file.type.startsWith('image/')) continue;
      try {
        const image = await decodeImage(file);
        // 解码期间页面可能已经卸载
        if (this.disposed) {
          if ('close' in image) (image as ImageBitmap).close();
          return added;
        }
        const card = this.addImage(image, undefined, dateFromFile(file));
        if ('close' in image) (image as ImageBitmap).close();
        added.push(card);
      } catch {
        // 解码失败：跳过这个文件
      }
    }
    return added;
  }

  /**
   * 用一张已解码的图片创建卡片并从树心飞出——addFiles 的内部实现，
   * 也可以直接调用（例如把程序化生成的 canvas 当作「照片」加进来）。
   */
  addImage(image: CanvasImageSource, caption?: string, date = ''): PhotoCard {
    this.ensureCapacity();
    const index = this.serial++;
    const text = caption ?? christmasWish(index);
    const texture = createPolaroidTexture(image, { caption: text, date, seed: 0x9e37 + index * 131 });
    const card = new PhotoCard({ id: `upload-${index}`, label: text, source: 'upload', front: texture }, this.assignOrbit(index), this.camera);
    this.mount(card);
    this.launch(card, 0, DURATION.launch, this.rng);
    this.emit('cardsChanged', card);
    return card;
  }

  // -------------------------------------------------------------------------
  // 片头与爆发
  // -------------------------------------------------------------------------

  /**
   * 片头：所有卡片从树心飞散到各自的轨道（约 1.6 秒，逐张略微错开）。可重复调用。
   * 已经在飞出途中的卡片不会被重新拉回树心——集成方可能在卡片陆续就绪时连续触发多次。
   */
  reveal(delay = 0): void {
    this.revealRequested = true;
    if (this.grabCard) this.release();
    this.unfocus();
    this.scatters.clear();
    // 每次调用用一个新的固定种子：同一次运行里可复现，多次调用又各不相同
    const rng = mulberry32(0xa51e + this.revealCount * 7919);
    this.revealCount += 1;
    let order = 0;
    for (const card of this.list) {
      if (this.launching.has(card)) continue;
      this.launch(card, delay + order * 0.045 + rng() * 0.05, DURATION.reveal * (0.9 + rng() * 0.2), rng);
      order += 1;
    }
  }

  /** 爆发：轨道上的卡片被沿 direction 为主的随机方向推开 3～6 个单位并带旋转，随后回落到轨道 */
  scatter(direction: THREE.Vector3, strength = 1): void {
    const amount = clamp(strength, 0, 4);
    if (amount <= 0) return;
    this.v1.copy(direction);
    if (this.v1.lengthSq() < 1e-8) this.v1.set(0, 0.25, 1);
    this.v1.normalize();
    const rng = this.rng;
    for (const card of this.list) {
      if (card.state !== 'orbit' && card.state !== 'hover') continue;
      // 以冲击波方向为主，叠加随机方向：每张卡片被推向不同的一侧，并且不会被压到地面以下
      const dir = randomUnitVector(rng, new Vector3()).multiplyScalar(0.55).addScaledVector(this.v1, 1.1 + rng() * 0.5);
      dir.normalize();
      dir.y = clamp(dir.y * 1.4, -0.3, 0.85);
      dir.normalize();
      this.scatters.set(card, {
        time: 0,
        duration: SCATTER.duration * (0.9 + rng() * 0.2),
        dir,
        distance: (SCATTER.distanceMin + rng() * (SCATTER.distanceMax - SCATTER.distanceMin)) * amount,
        axis: randomUnitVector(rng, new Vector3()),
        spin: (rng() * 2 - 1) * SCATTER.spin * Math.min(amount, 1.6),
      });
    }
  }

  // -------------------------------------------------------------------------
  // 拾取与交互
  // -------------------------------------------------------------------------

  /**
   * 卡片是否被树挡住了（整张看不见）。卡片转到树后面时，拾取面片照样能被射线打中，
   * 但用户看到的是树，抓到一个看不见的东西会很奇怪——所以 pick 与 hover 都先过这一道。
   * 在卡片面上取 9 个点，逐个看「相机 → 该点」的连线有没有穿过树冠；至少 8 个被挡才算。
   */
  isCovered(card: PhotoCard): boolean {
    this.camera.getWorldPosition(this.camPos);
    const { position, quaternion } = card.pose;
    let covered = 0;
    for (const [u, v] of COVER_SAMPLES) {
      this.coverPoint.set(u * CARD_SIZE.width, v * CARD_SIZE.height, 0).applyQuaternion(quaternion).add(position);
      if (lineCovered(this.camPos, this.coverPoint)) covered++;
    }
    return covered >= COVER_LIMIT;
  }

  /** 屏幕拾取（NDC）。命中范围比卡片大一圈；展示状态下只有被展示的那张可以被拾取。
   * 被树挡住的卡片会被跳过：看得见才抓得到。 */
  pick(ndcX: number, ndcY: number): PhotoCard | null {
    this.object3D.updateMatrixWorld(true);
    this.camera.updateMatrixWorld();
    this.ndc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndc, this.camera);

    const focused = this.focusCard;
    if (focused) {
      return focused.pickable && this.raycaster.intersectObject(focused.hitMesh, false).length > 0 ? focused : null;
    }
    const meshes: THREE.Mesh[] = [];
    for (const card of this.list) {
      if (card.pickable) meshes.push(card.hitMesh);
    }
    const hits = this.raycaster.intersectObjects(meshes, false);
    for (const hit of hits) {
      const card = hit.object.userData.card as PhotoCard | undefined;
      // 射线由近到远：被树挡住的那张跳过去，接着看后面有没有看得见的
      if (card && !this.isCovered(card)) return card;
    }
    return null;
  }

  setHovered(card: PhotoCard | null): void {
    // 被树挡住的卡片不高亮：高亮出现在树后面，像是在指一个看不见的东西
    if (card && this.isCovered(card)) card = null;
    const current = this.hovered;
    if (current === card) return;
    if (current) current.state = 'orbit';
    // 正被捏住或展示中的卡片不进入 hover
    if (card && card.state === 'orbit') card.state = 'hover';
  }

  /** 抓取：卡片抬起并开始跟随指针 */
  grab(card: PhotoCard, ndcX: number, ndcY: number): void {
    if (!card.pickable) return;
    if (this.grabCard === card) {
      this.dragTo(ndcX, ndcY);
      return;
    }
    // 手上已经捏着另一张 / 正在展示别的照片：先让它们回去
    if (this.grabCard) this.release();
    if (this.focusCard && this.focusCard !== card) this.unfocus();

    const wasFocused = this.focusCard === card;
    this.focusCard = null;
    this.grabCard = card;
    this.launching.delete(card);
    card.state = 'grabbed';
    card.tween.cancel();

    this.pointer.set(ndcX, ndcY);
    this.prevPointer.copy(this.pointer);
    this.pointerVel.set(0, 0);
    // 记住捏合点相对卡片中心的偏移：捏住哪儿就保持那个相对位置，卡片不会突然吸到指尖
    this.ndcCenter.copy(card.pose.position).project(this.camera);
    this.grabOffset.set(this.ndcCenter.x - ndcX, this.ndcCenter.y - ndcY);
    // 记住沿视轴的深度，之后在这个深度上跟随
    this.forward.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    this.grabDepth = this.v1.copy(card.pose.position).sub(this.camera.position).dot(this.forward);

    if (wasFocused) this.emit('unfocus', card);
    this.emit('grab', card);
  }

  /** 跟随指针移动（平滑跟随） */
  dragTo(ndcX: number, ndcY: number): void {
    if (!this.grabCard) return;
    this.pointer.set(ndcX, ndcY);
  }

  /** 松开：沿弧线飞回当前的轨道位置 */
  release(): void {
    const card = this.grabCard;
    if (!card) return;
    this.grabCard = null;
    card.zoom = 1;
    this.glide(card, 'orbit', DURATION.release, 0.22);
    this.emit('release', card);
  }

  /** 进入独立展示：移动到屏幕中心并放大 */
  focus(card: PhotoCard): void {
    if (card.state === 'hidden' || this.focusCard === card) return;
    if (this.grabCard && this.grabCard !== card) this.release();
    const previous = this.focusCard;
    this.grabCard = null;
    this.focusCard = card;
    card.zoom = 1;
    this.glide(card, 'focused', DURATION.focus, 0.16);
    if (previous && previous !== card) {
      previous.zoom = 1;
      this.glide(previous, 'orbit', DURATION.unfocus, 0.22);
      this.emit('unfocus', previous);
    }
    this.emit('focus', card);
  }

  /** 关闭展示：沿弧线回到轨道 */
  unfocus(): void {
    const card = this.focusCard;
    if (!card) return;
    this.focusCard = null;
    card.zoom = 1;
    this.glide(card, 'orbit', DURATION.unfocus, 0.22);
    this.emit('unfocus', card);
  }

  /**
   * 对选中的卡片施加缩放。factor 是相对上一帧的比值（> 1 放大）：
   * - 展示中：0.8～3.2，缩到 0.95 以下自动合上（双手靠近 = 合上照片）；
   * - 捏在手上：0.6～2.2，超过 1.45 自动进入展示，低于 0.7 自动松手；
   * - 都没有：什么都不做，由集成方把缩放转给整个场景。
   */
  applyZoom(factor: number): void {
    if (!(factor > 0) || !Number.isFinite(factor)) return;
    const card = this.focusCard ?? this.grabCard;
    if (!card) return;
    if (card === this.focusCard) {
      card.zoom = clamp(card.zoom * factor, ZOOM.focusMin, ZOOM.focusMax);
      if (card.zoom < ZOOM.focusClose) this.unfocus();
      return;
    }
    card.zoom = clamp(card.zoom * factor, ZOOM.grabMin, ZOOM.grabMax);
    if (card.zoom > ZOOM.grabFocus) this.focus(card);
    else if (card.zoom < ZOOM.grabDrop) this.release();
  }

  /** 订阅事件，返回取消订阅的函数 */
  on(event: PhotoEvent, cb: PhotoEventListener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  }

  // -------------------------------------------------------------------------
  // SceneModule
  // -------------------------------------------------------------------------

  /**
   * 聚焦时卡片到相机的距离：高度约占视口高度的 60%，
   * 同时宽度不超过视口的 82%（竖屏时由后者决定，所以不会超出画面）。
   * 集成方在 'focus' 事件里把它交给景深：scene.setFocusDistance(photos.focusDistance)。
   */
  get focusDistance(): number {
    const tanHalf = Math.tan((this.camera.fov * Math.PI) / 360);
    const { width, height } = this.viewport;
    const aspect = width > 0 && height > 0 ? width / height : this.camera.aspect;
    const safeAspect = aspect > 0.05 ? aspect : 1;
    return Math.max(
      (CARD_SIZE.height * 0.5) / (tanHalf * FOCUS.heightShare),
      (CARD_SIZE.width * 0.5) / (tanHalf * safeAspect * FOCUS.widthShare),
    );
  }

  update(dt: number, elapsed: number): void {
    const step = clamp(dt, 0, 0.05);
    this.clock = elapsed;

    // object3D 可能被挂在带变换的父节点下：先把「世界 → 它的局部空间」的换算准备好
    this.object3D.updateWorldMatrix(true, false);
    this.invMatrix.copy(this.object3D.matrixWorld).invert();
    this.invMatrix.decompose(this.v1, this.parentQuatInv, this.scaleScratch);

    for (const card of this.list) card.orbit.angle += card.orbit.speed * step;

    // 悬停中的卡片慢慢转到了树后面：撤掉高亮。之后要等指针再移到它上面才重新高亮
    const hovered = this.hovered;
    if (hovered && this.isCovered(hovered)) hovered.state = 'orbit';

    // 指针速度（NDC/s），平滑后用于卡片的倾斜滞后
    const smooth = 1 - Math.exp(-9 * step);
    if (this.grabCard && step > 0) {
      this.pointerVel.x += ((this.pointer.x - this.prevPointer.x) / step - this.pointerVel.x) * smooth;
      this.pointerVel.y += ((this.pointer.y - this.prevPointer.y) / step - this.pointerVel.y) * smooth;
    } else {
      this.pointerVel.multiplyScalar(1 - smooth);
    }
    this.prevPointer.copy(this.pointer);

    for (const card of this.list) {
      // 聚焦别的照片时，其余卡片压暗并略向后退，给展示中的照片让出纵深
      card.dimTarget = this.focusCard && card !== this.focusCard ? 1 : 0;
      this.computeTarget(card, this.target);
      card.advance(step, this.target);
      // 飞出 / 回归的补间走到头了，卡片从此交给阻尼跟随
      if (!card.tween.active) this.launching.delete(card);
      this.applyScatter(card, step);
      card.updateEffects(step);
      card.applyToWorld(this.invMatrix, this.parentQuatInv);
    }
    this.updateRetiring(step);
  }

  resize(width: number, height: number, pixelRatio: number): void {
    this.viewport.width = Math.max(0, width);
    this.viewport.height = Math.max(0, height);
    this.viewport.pixelRatio = pixelRatio;
  }

  dispose(): void {
    this.disposed = true;
    for (const card of this.list) card.dispose();
    for (const item of this.retiring) item.card.dispose();
    this.list.length = 0;
    this.retiring.length = 0;
    this.scatters.clear();
    this.launching.clear();
    this.listeners.clear();
    this.focusCard = null;
    this.grabCard = null;
    this.object3D.removeFromParent();
  }

  // -------------------------------------------------------------------------
  // 内部：位姿
  // -------------------------------------------------------------------------

  /** 轨道上的休息位姿（世界空间）。tiltScale < 1 时把固定倾角收小 */
  private restPose(card: PhotoCard, out: Pose, tiltScale = 1): void {
    card.orbitPose(this.clock, tiltScale, out);
    const dim = card.dimmed;
    if (dim > 0.001) {
      this.v1.copy(this.camera.position).sub(out.position).normalize();
      out.position.addScaledVector(this.v1, -0.8 * dim);
    }
  }

  /** 当前状态下卡片想去的地方 */
  private computeTarget(card: PhotoCard, out: Pose): Pose {
    const camera = this.camera;
    switch (card.state) {
      case 'hover': {
        // 放大一点、朝相机倾正，并朝观众探出一点
        this.restPose(card, out, 0.4);
        this.v1.copy(camera.position).sub(out.position).normalize();
        out.position.addScaledVector(this.v1, 0.22);
        out.scale = 1.06;
        break;
      }
      case 'grabbed': {
        // 在相机空间里按「视轴深度」定位：不论指针在屏幕的哪个位置，卡片都保持同样的大小
        const depth = Math.max(1.4, this.grabDepth - LIFT);
        const halfHeight = Math.tan((camera.fov * Math.PI) / 360) * depth;
        this.v1
          .set((this.pointer.x + this.grabOffset.x) * halfHeight * camera.aspect, (this.pointer.y + this.grabOffset.y) * halfHeight, -depth)
          .applyQuaternion(camera.quaternion)
          .add(camera.position);
        out.position.copy(this.v1);
        // 倾斜滞后：指针移动得越快，卡片越是被甩向运动方向的后方，像被指尖捏着
        const yaw = clamp(this.pointerVel.x * 0.26, -0.34, 0.34);
        const pitch = clamp(-this.pointerVel.y * 0.26, -0.3, 0.3);
        const roll = clamp(-this.pointerVel.x * 0.08, -0.12, 0.12);
        out.quaternion.copy(camera.quaternion).multiply(this.q1.setFromEuler(this.euler.set(pitch, yaw, roll)));
        out.scale = card.zoom;
        break;
      }
      case 'focused': {
        // 相机正前方、屏幕居中，带极轻的漂浮
        const t = this.clock;
        this.v1.set(Math.sin(t * 0.9) * 0.012, Math.cos(t * 0.7) * 0.014, -this.focusDistance).applyQuaternion(camera.quaternion).add(camera.position);
        out.position.copy(this.v1);
        out.quaternion
          .copy(camera.quaternion)
          .multiply(this.q1.setFromEuler(this.euler.set(Math.sin(t * 0.8) * 0.006, Math.cos(t * 0.6) * 0.008, 0)));
        out.scale = card.zoom;
        break;
      }
      default:
        this.restPose(card, out);
    }
    return out;
  }

  /** 让卡片切到某个状态，并从当前位姿沿弧线补间到该状态的目标位姿 */
  private glide(card: PhotoCard, state: PhotoState, duration: number, arc: number): void {
    this.launching.delete(card);
    card.state = state;
    const target = this.computeTarget(card, this.target);
    const from = card.pose.position;
    const control = this.v1.copy(from).lerp(target.position, 0.5);
    // 侧向偏移取水平面内垂直于连线的方向，正负跟卡片的固定偏航一致：同一张卡片每次都往同一侧弯
    const to = target.position;
    this.v2.set(to.z - from.z, 0, -(to.x - from.x));
    if (this.v2.lengthSq() < 1e-6) this.v2.set(1, 0, 0);
    const span = from.distanceTo(to);
    control.addScaledVector(this.v2.normalize(), span * arc * (card.orbit.tiltYaw >= 0 ? 1 : -1));
    control.y += span * 0.06;
    card.tween.begin(card.pose, control, duration, 0, easeInOutCubic as Ease);
  }

  /** 让一张卡片从树心飞散到轨道：起点在树心，途中翻一次面，走一条向外鼓的弧线 */
  private launch(card: PhotoCard, delay: number, duration: number, rng: Rng): void {
    this.restPose(card, this.target);
    card.pose.position.copy(TREE_CENTER).addScaledVector(randomUnitVector(rng, this.v1), 0.15);
    // 起点朝向 = 目标朝向绕一根近似水平的轴转过一个较大的角度：飞行途中翻到正面
    const axis = randomUnitVector(rng, this.v2);
    axis.y *= 0.35;
    axis.normalize();
    const turn = (rng() < 0.5 ? -1 : 1) * (1.5 + rng());
    card.pose.quaternion.copy(this.target.quaternion).multiply(this.q1.setFromAxisAngle(axis, turn));
    card.pose.scale = 0.28;
    // 控制点：起点与终点的中点再向外（远离树心）推出一些
    const control = this.v2.copy(TREE_CENTER).lerp(this.target.position, 0.5);
    randomUnitVector(rng, this.v1);
    control.addScaledVector(this.v1.set(this.v1.x, this.v1.y * 0.6, this.v1.z), 0.5 + rng() * 1.1);
    card.tween.begin(card.pose, control, duration, delay, easeOutCubic as Ease);
    card.state = 'orbit';
    this.launching.add(card);
  }

  /** 爆发的位移与旋转叠在卡片自己的位姿动画之上，轨道照常运转 */
  private applyScatter(card: PhotoCard, dt: number): void {
    const state = this.scatters.get(card);
    if (!state) return;
    state.time += dt;
    const u = clamp01(state.time / state.duration);
    // 前 20% 被冲击波推开（快速出发），之后缓入缓出地回落
    const k = u < SCATTER.pushShare ? easeOutCubic(u / SCATTER.pushShare) : 1 - easeInOutCubic((u - SCATTER.pushShare) / (1 - SCATTER.pushShare));
    if (k > 0) {
      card.pose.position.addScaledVector(state.dir, state.distance * k);
      card.pose.quaternion.premultiply(this.q1.setFromAxisAngle(state.axis, state.spin * k));
      // 不要沉到地面以下
      if (card.pose.position.y < 0.95) card.pose.position.y = 0.95;
    }
    if (u >= 1) this.scatters.delete(card);
  }

  private updateRetiring(dt: number): void {
    for (let i = this.retiring.length - 1; i >= 0; i--) {
      const item = this.retiring[i];
      const k = clamp01((item.time + dt) / DURATION.retire);
      item.time += dt;
      const eased = easeInCubic(k);
      const pose = item.card.pose;
      pose.position.lerpVectors(item.fromPosition, TREE_CENTER, eased);
      pose.quaternion.copy(item.fromQuaternion).multiply(this.q1.setFromAxisAngle(this.v2.set(0.3, 1, 0.2).normalize(), eased * 1.4));
      pose.scale = item.fromScale + (0.03 - item.fromScale) * eased;
      if (k >= 1) {
        this.retiring.splice(i, 1);
        item.card.dispose();
        continue;
      }
      item.card.updateEffects(dt);
      item.card.applyToWorld(this.invMatrix, this.parentQuatInv);
    }
  }

  // -------------------------------------------------------------------------
  // 内部：卡片生命周期
  // -------------------------------------------------------------------------

  /**
   * 轨道参数：半径、高度、速度取自 BANDS（见其注释）。默认的六张按顺序填进两条带；
   * 上传的卡片插到低位十字的四个斜向空当里（与十字上的卡片相隔 45°，随十字一起刚性转动）。
   * 随机量只管半径 / 高度的零点几、上下浮动与倾角这些「打破整齐感」的细节，不动决定构图的量。
   */
  /**
   * 给第 index 张卡片分配轨道。所有卡片（内置的也好、用户的也好）统一轮流占用
   * 两条带上的 6 个轨道位（低位十字 4 个 + 高位相对 2 个），第 7 张回到第 1 位，
   * 同一轨道位的下一张相位错开 180°——这样任何数量、任何来源的卡片都均匀散在树四周，
   * 不会出现「一摞叠在同一处」。
   *
   * index 必须单调递增（调用方传 serial）：卡片被移除后新卡片继续用更大的序号，
   * 避免新卡复用了一个还活着的位置、相位撞上叠在一起。
   */
  private assignOrbit(index: number): PhotoOrbit {
    const rng = this.rng;
    const sign = (): number => (rng() < 0.5 ? -1 : 1);
    const lowCount = BANDS[LOW_BAND].heights.length;
    const slots = lowCount + BANDS[1].heights.length;
    const slot = index % slots;
    const round = Math.floor(index / slots);
    const band = BANDS[slot < lowCount ? LOW_BAND : 1];
    const member = slot < lowCount ? slot : slot - lowCount;
    return {
      radius: band.radius + (rng() - 0.5) * 0.12,
      height: band.heights[member] + (rng() - 0.5) * 0.12,
      // 同轨道带的第 round 轮卡片插在格点之间（偏移半个步长）：低位带 4+4 张铺满一圈 8 个位，
      // 高位带 2+2 张铺满 4 个位，任意两张的角差至少 step/2，不会出现两两撞角度叠在一起
      angle: band.phase + band.step * member + round * (band.step / 2),
      speed: band.speed,
      bobAmp: 0.11 + rng() * 0.07,
      bobPeriod: 6 + rng() * 3,
      bobPhase: rng() * TAU,
      swayAmp: 0.02 + rng() * 0.025,
      swayPhase: rng() * TAU,
      tiltYaw: (0.17 + rng() * 0.145) * sign(),
      tiltPitch: (0.07 + rng() * 0.17) * sign(),
      tiltRoll: (0.026 + rng() * 0.045) * sign(),
    };
  }

  private mount(card: PhotoCard): void {
    card.pose.position.copy(TREE_CENTER);
    card.pose.scale = 0.2;
    // 卡片同时挂默认层（正常渲染 + 射线拾取）与 PHOTO_LAYER：景深的锐利掩码只渲染这一层，
    // 否则转到树后面的卡片会被远景柔化糊掉。Group 的 layers 不会传染给子对象，要逐个开
    card.object3D.traverse((node) => node.layers.enable(PHOTO_LAYER));
    this.object3D.add(card.object3D);
    this.list.push(card);
  }

  /** 上传超过上限：替换最旧的上传卡片；一张上传的都没有（上限很小）时才轮到默认卡片 */
  private ensureCapacity(): void {
    if (this.list.length < this.maxCards) return;
    const oldest = this.list.find((card) => card.source === 'upload') ?? this.list[0];
    if (oldest) this.retire(oldest);
  }

  /** 让一张卡片缩回树心，然后释放 */
  private retire(card: PhotoCard): void {
    const index = this.list.indexOf(card);
    if (index < 0) return;
    if (this.focusCard === card) {
      this.focusCard = null;
      this.emit('unfocus', card);
    }
    if (this.grabCard === card) {
      this.grabCard = null;
      this.emit('release', card);
    }
    this.list.splice(index, 1);
    this.scatters.delete(card);
    this.launching.delete(card);
    card.tween.cancel();
    card.state = 'orbit';
    card.dimTarget = 0;
    this.retiring.push({
      card,
      time: 0,
      fromPosition: card.pose.position.clone(),
      fromQuaternion: card.pose.quaternion.clone(),
      fromScale: card.pose.scale,
    });
  }

  private emit(event: PhotoEvent, card: PhotoCard | null): void {
    const set = this.listeners.get(event);
    if (!set) return;
    // 复制一份再遍历：监听器里可能反过来取消订阅或触发别的事件
    for (const cb of [...set]) cb(card);
  }
}

// ---------------------------------------------------------------------------
// 上传辅助
// ---------------------------------------------------------------------------

/** 日期：文件名里若有 8 位日期就用它，否则用文件的最后修改时间。格式 "12 · 24" */
function dateFromFile(file: File): string {
  const digits = file.name.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
  const fallback = new Date(file.lastModified);
  const month = digits ? Number(digits[2]) : fallback.getMonth() + 1;
  const day = digits ? Number(digits[3]) : fallback.getDate();
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return '';
  return `${String(month).padStart(2, '0')} · ${String(day).padStart(2, '0')}`;
}

/** 解码图片文件：优先 createImageBitmap（按 EXIF 方向摆正），不支持时退回 <img> */
async function decodeImage(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      // 某些浏览器不认识这个选项，退回不带选项的形式
    }
    try {
      return await createImageBitmap(file);
    } catch {
      // 走最后的 <img> 路径
    }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('image decode failed'));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

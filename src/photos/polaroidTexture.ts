import { CanvasTexture, SRGBColorSpace, type Texture } from 'three';
import { mulberry32, type Rng } from '../core/math';
// 手写体 caption 用的斜体衬线字（OFL 许可，已在依赖里）。只取 500 italic 一个字重，避免多加载字体文件
import '@fontsource/playfair-display/500-italic.css';

type Ctx = CanvasRenderingContext2D;

/** 拍立得贴图的版式（像素）。1024 × 1229 对应卡片 5:6 的比例 */
export const POLAROID = {
  width: 1024,
  height: 1229,
  /** 四边白框宽度 */
  frame: 62,
  /** 底部留白高度 */
  footer: 267,
  /** 图片区域边长 */
  image: 900,
} as const;

export interface PolaroidOptions {
  /** 底部留白处的手写 caption */
  caption: string;
  /** 右下角的小日期，例如 "12 · 24" */
  date?: string;
  /** 纸面颗粒的随机种子（固定种子 → 每次合成的颗粒一致，便于截图对比） */
  seed?: number;
}

const CAPTION_FAMILY = '"Playfair Display", "Songti SC", "STSong", "SimSun", "Noto Serif CJK SC", Georgia, "Times New Roman", serif';
const CAPTION_COLOR = '#3a3f4a';
const DATE_COLOR = '#8d93a0';
/** caption 可用的最大宽度：扣掉左右留白，日期占着右下角所以不与 caption 抢位置 */
const CAPTION_MAX_WIDTH = POLAROID.image - 28;

const captionFont = (size: number): string => `italic 500 ${size}px ${CAPTION_FAMILY}`;

// ---------------------------------------------------------------------------
// 字体
// ---------------------------------------------------------------------------

let fontPromise: Promise<void> | null = null;

/**
 * 等 caption 字体就绪。Canvas 不会因为字体晚到而重绘，所以必须先等到字体再合成贴图；
 * 字体加载失败或超时则直接使用回退的 Georgia，不阻塞流程。
 */
export function ensureCaptionFont(): Promise<void> {
  if (!fontPromise) {
    const load =
      typeof document !== 'undefined' && 'fonts' in document
        ? document.fonts
            .load(captionFont(64), 'Aurora Night 12 · 24')
            .then(
              () => undefined,
              () => undefined,
            )
        : Promise.resolve();
    const timeout = new Promise<void>((resolve) => {
      setTimeout(resolve, 2500);
    });
    fontPromise = Promise.race([load, timeout]);
  }
  return fontPromise;
}

// ---------------------------------------------------------------------------
// 纸面
// ---------------------------------------------------------------------------

function linear(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, stops: Array<[number, string]>): CanvasGradient {
  const gradient = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  return gradient;
}

function radial(ctx: Ctx, x: number, y: number, radius: number, stops: Array<[number, string]>): CanvasGradient {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  return gradient;
}

/**
 * 内阴影：把描边画在裁剪框之外，只有它的投影会落进框内。
 * 用来表现「相纸略低于白框」以及纸片四边的收暗。
 */
function insetShadow(ctx: Ctx, x: number, y: number, w: number, h: number, blur: number, color: string): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.shadowColor = color;
  ctx.shadowBlur = blur;
  ctx.lineWidth = blur * 2;
  ctx.strokeStyle = '#000';
  ctx.strokeRect(x - blur, y - blur, w + blur * 2, h + blur * 2);
  ctx.restore();
}

/**
 * 逐像素颗粒。纸面与图片区域分别给不同的强度：
 * 纸面只要极细的「纸纤维」感，图片区域稍强一点，让程序化画作与上传照片都带上一点胶片质感。
 */
function addGrain(ctx: Ctx, rng: Rng): void {
  const { width, height, frame, image } = POLAROID;
  const data = ctx.getImageData(0, 0, width, height);
  const pixels = data.data;
  const left = frame;
  const right = frame + image;
  let i = 0;
  for (let y = 0; y < height; y++) {
    const inRow = y >= left && y < right;
    for (let x = 0; x < width; x++, i += 4) {
      const n = (rng() - 0.5) * (inRow && x >= left && x < right ? 9 : 7);
      pixels[i] += n;
      pixels[i + 1] += n;
      pixels[i + 2] += n;
    }
  }
  ctx.putImageData(data, 0, 0);
}

/** 纸面底色：不是死板的纯白，而是带一点暖意的相纸，左上被灯照亮、右下略沉 */
function paintPaper(ctx: Ctx): void {
  const { width: W, height: H } = POLAROID;
  ctx.fillStyle = linear(ctx, 0, 0, W, H, [
    [0, '#fdfcf8'],
    [0.55, '#f8f5ee'],
    [1, '#efebe1'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 左上角的暖色光源
  ctx.fillStyle = radial(ctx, W * 0.26, H * 0.14, H * 0.95, [
    [0, 'rgba(255,236,205,0.16)'],
    [1, 'rgba(255,236,205,0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 右下角一点冷色，和左上的暖色形成极淡的对角关系
  ctx.fillStyle = radial(ctx, W * 1.04, H * 1.06, H * 0.85, [
    [0, 'rgba(118,132,170,0.11)'],
    [1, 'rgba(118,132,170,0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 斜向的一道光泽，模拟相纸表面的微弱反光
  ctx.fillStyle = linear(ctx, 0, 0, W * 0.9, H * 0.9, [
    [0, 'rgba(255,255,255,0)'],
    [0.42, 'rgba(255,255,255,0.07)'],
    [0.56, 'rgba(255,255,255,0.07)'],
    [1, 'rgba(255,255,255,0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 纸片四边收暗（很轻），让卡片在空间里有「厚度」的暗示
  insetShadow(ctx, 0, 0, W, H, 22, 'rgba(62,52,40,0.13)');
}

/** 图片源的原始尺寸。<img> 用 naturalWidth（加载完成前 width 为 0），其余（canvas / ImageBitmap）直接读 width */
function sourceSize(image: CanvasImageSource): { width: number; height: number } {
  const source = image as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number };
  return {
    width: source.naturalWidth || source.width || 0,
    height: source.naturalHeight || source.height || 0,
  };
}

/** cover 裁切：铺满目标正方形，多余的边裁掉。竖图把焦点放在偏上的位置（人脸通常在上半部分） */
function drawCover(ctx: Ctx, image: CanvasImageSource, dx: number, dy: number, size: number): void {
  const { width: srcW, height: srcH } = sourceSize(image);
  if (!(srcW > 0) || !(srcH > 0)) return;
  const scale = Math.max(size / srcW, size / srcH);
  const cropW = size / scale;
  const cropH = size / scale;
  const focusY = srcH > srcW * 1.15 ? 0.4 : 0.5;
  ctx.drawImage(image, (srcW - cropW) / 2, (srcH - cropH) * focusY, cropW, cropH, dx, dy, size, size);
}

// ---------------------------------------------------------------------------
// 文字
// ---------------------------------------------------------------------------

interface FittedText {
  text: string;
  size: number;
}

/** 缩小字号直到放得下；实在放不下再截断加省略号（上传照片的文件名可能很长） */
function fitText(ctx: Ctx, text: string, maxWidth: number, startSize: number, minSize: number): FittedText {
  let size = startSize;
  ctx.font = captionFont(size);
  for (; size > minSize && ctx.measureText(text).width > maxWidth; size -= 2) {
    ctx.font = captionFont(size);
  }
  let result = text;
  if (ctx.measureText(result).width > maxWidth) {
    while (result.length > 1 && ctx.measureText(`${result.trimEnd()}…`).width > maxWidth) {
      result = result.slice(0, -1);
    }
    result = `${result.trimEnd()}…`;
  }
  return { text: result, size };
}

/** 带字距的小字（日期、背面的字样），逐字绘制以便控制间距 */
function drawSpacedText(ctx: Ctx, text: string, x: number, y: number, spacing: number, align: 'left' | 'center' | 'right'): void {
  const chars = [...text];
  const widths = chars.map((ch) => ctx.measureText(ch).width);
  const total = widths.reduce((sum, w) => sum + w, 0) + spacing * Math.max(0, chars.length - 1);
  let cursor = align === 'left' ? x : align === 'center' ? x - total / 2 : x - total;
  chars.forEach((ch, i) => {
    ctx.fillText(ch, cursor, y);
    cursor += widths[i] + spacing;
  });
}

// ---------------------------------------------------------------------------
// 合成
// ---------------------------------------------------------------------------

/** 把一张图合成为完整的拍立得画面（白框 + 图片 + caption + 日期 + 纸面质感） */
export function composePolaroid(image: CanvasImageSource, options: PolaroidOptions): HTMLCanvasElement {
  const { width: W, height: H, frame } = POLAROID;
  const size = POLAROID.image;
  const footerTop = frame + size;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  // 合成的最后一步是逐像素铺颗粒（getImageData / putImageData）：willReadFrequently 让画布留在内存里，
  // 省掉显卡回读，也不会在控制台里留下「多次回读」的警告
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return canvas;

  const rng = mulberry32(options.seed ?? 0x5eed);
  paintPaper(ctx);

  // 图片区域：先铺一层深色底（图片透明或解码不完整时不会露出纸白），再 cover 裁切
  ctx.fillStyle = '#0b1020';
  ctx.fillRect(frame, frame, size, size);
  drawCover(ctx, image, frame, frame, size);

  // 相纸边缘的薄影：底边与右边更明显，像是照片微微凸出于纸面
  insetShadow(ctx, frame, frame, size, size, 9, 'rgba(20,16,12,0.34)');
  ctx.save();
  ctx.beginPath();
  ctx.rect(frame, frame, size, size);
  ctx.clip();
  ctx.fillStyle = linear(ctx, frame, frame, frame + size, frame + size, [
    [0, 'rgba(255,255,255,0.05)'],
    [0.5, 'rgba(255,255,255,0)'],
    [1, 'rgba(0,0,0,0.05)'],
  ]);
  ctx.fillRect(frame, frame, size, size);
  ctx.restore();
  ctx.strokeStyle = 'rgba(0,0,0,0.16)';
  ctx.lineWidth = 1;
  ctx.strokeRect(frame + 0.5, frame + 0.5, size - 1, size - 1);

  // caption：写在底部留白偏上的位置，带一点极小的倾斜，像手写上去的
  const fitted = fitText(ctx, options.caption, CAPTION_MAX_WIDTH, 60, 30);
  ctx.save();
  ctx.translate(frame + 16, footerTop + 96);
  ctx.rotate(-0.012);
  ctx.font = captionFont(fitted.size);
  ctx.fillStyle = CAPTION_COLOR;
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(58,63,74,0.35)';
  ctx.shadowBlur = 1.2;
  ctx.fillText(fitted.text, 0, 0);
  ctx.restore();

  // 日期：右下角一行很小的字
  if (options.date) {
    ctx.save();
    ctx.font = captionFont(25);
    ctx.fillStyle = DATE_COLOR;
    ctx.textBaseline = 'alphabetic';
    drawSpacedText(ctx, options.date, W - frame - 6, H - 36, 2.4, 'right');
    ctx.restore();
  }

  addGrain(ctx, rng);
  return canvas;
}

function createTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const texture = new CanvasTexture(canvas);
  // 贴图是 sRGB 编码的颜色数据；各向异性过滤保证卡片倾斜时 caption 仍然清晰
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

/** 由任意图片源（canvas / ImageBitmap / img）生成拍立得正面贴图 */
export function createPolaroidTexture(image: CanvasImageSource, options: PolaroidOptions): CanvasTexture {
  return createTexture(composePolaroid(image, options));
}

// ---------------------------------------------------------------------------
// 背面
// ---------------------------------------------------------------------------

/** 拍立得背面：米白纸面 + 居中的一行小字。所有卡片共用一张 */
export function composePaperBack(): HTMLCanvasElement {
  const { width: W, height: H } = POLAROID;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  // 合成的最后一步是逐像素铺颗粒（getImageData / putImageData）：willReadFrequently 让画布留在内存里，
  // 省掉显卡回读，也不会在控制台里留下「多次回读」的警告
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return canvas;

  ctx.fillStyle = linear(ctx, 0, 0, W, H, [
    [0, '#f2ecdf'],
    [0.6, '#ece5d5'],
    [1, '#e2d9c6'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 背面靠环境光更暗一些，暖色光源偏右上
  ctx.fillStyle = radial(ctx, W * 0.72, H * 0.2, H * 1.0, [
    [0, 'rgba(255,238,210,0.2)'],
    [1, 'rgba(255,238,210,0)'],
  ]);
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = radial(ctx, W * 0.1, H * 0.95, H * 0.8, [
    [0, 'rgba(104,98,112,0.13)'],
    [1, 'rgba(104,98,112,0)'],
  ]);
  ctx.fillRect(0, 0, W, H);

  // 相纸背面的压印：两圈很淡的同心圆 + 中间的小菱星
  const cx = W / 2;
  const cy = H / 2;
  ctx.strokeStyle = 'rgba(150,138,112,0.2)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, 168, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(150,138,112,0.12)';
  ctx.beginPath();
  ctx.arc(cx, cy, 152, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(150,138,112,0.5)';
  ctx.beginPath();
  const starR = 13;
  for (let i = 0; i < 8; i++) {
    const angle = (i / 8) * Math.PI * 2 - Math.PI / 2;
    const r = i % 2 === 0 ? starR : starR * 0.36;
    const px = cx + Math.cos(angle) * r;
    const py = cy - 92 + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#8f8674';
  ctx.font = `italic 500 31px ${CAPTION_FAMILY}`;
  ctx.textBaseline = 'middle';
  drawSpacedText(ctx, 'AURORA TREE · 2026', cx, cy + 6, 7, 'center');

  // 纸片四边收暗
  insetShadow(ctx, 0, 0, W, H, 24, 'rgba(70,58,42,0.16)');

  addGrain(ctx, mulberry32(0xbacc));
  return canvas;
}

let backTexture: CanvasTexture | null = null;
let backUsers = 0;

/** 取得共享的背面贴图（引用计数）。用完必须调用 releasePaperBackTexture() */
export function acquirePaperBackTexture(): Texture {
  if (!backTexture) backTexture = createTexture(composePaperBack());
  backUsers += 1;
  return backTexture;
}

export function releasePaperBackTexture(): void {
  backUsers = Math.max(0, backUsers - 1);
  if (backUsers === 0 && backTexture) {
    backTexture.dispose();
    backTexture = null;
  }
}

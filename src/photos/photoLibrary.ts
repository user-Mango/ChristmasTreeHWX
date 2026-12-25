/**
 * 本地照片库：项目根目录下 `user-photos/` 里存放的图片。
 *
 * 前端只用相对路径访问（`/api/photos`、`/user-photos/...`），不写死域名或盘符；
 * 服务端的实际目录由 Vite 插件根据项目根解析。这个模块里的纯函数同时给前端和
 * Vite 插件用，保证两边对文件名的判断一致。
 */

/** 目录名（相对项目根）。用户把想展示的图片直接放进这个文件夹即可。 */
export const PHOTO_LIBRARY_DIR_NAME = 'user-photos';

/** 接口前缀（服务端路由，见 scripts/vite-photo-library.ts） */
export const PHOTO_API_BASE = '/api/photos';

/** 图片访问前缀 */
export const PHOTO_FILE_BASE = `/${PHOTO_LIBRARY_DIR_NAME}`;

/** 单张图片大小上限：20 MB */
export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;

/** 允许的图片扩展名 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif']);

/** 文件名主体最长保留的字符数 */
const MAX_BASENAME_LENGTH = 80;

export interface LibraryPhoto {
  /** 磁盘上的文件名（已经过清理） */
  name: string;
  /** 前端可直接加载的相对 URL */
  url: string;
  /** 文件字节数 */
  size: number;
  /** 最后修改时间（毫秒时间戳） */
  mtime: number;
}

/** 由文件名得到可访问的相对 URL（文件名可能含中文、空格） */
export function photoUrl(name: string): string {
  return `${PHOTO_FILE_BASE}/${encodeURIComponent(name)}`;
}

/**
 * 把任意输入文件名清理成安全的图片文件名；不是图片或清理后为空时返回空字符串。
 * 只取最后一段路径，杜绝 `../`；统一小写扩展名；去掉控制字符。
 */
export function sanitizePhotoName(input: string): string {
  const base = String(input ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/^[\s.]+|[\s.]+$/g, '') ?? '';
  if (!base) return '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const stem = base.slice(0, dot).slice(0, MAX_BASENAME_LENGTH).trim();
  const ext = base.slice(dot).toLowerCase();
  if (!stem || !IMAGE_EXTENSIONS.has(ext)) return '';
  return `${stem}${ext}`;
}

/** 判断文件是否是可识别的图片（按扩展名） */
export function isPhotoName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && IMAGE_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/** 目录里已有同名文件时，追加 -2、-3…… 而不是覆盖 */
export function uniquePhotoName(taken: ReadonlySet<string>, desired: string): string {
  if (!taken.has(desired)) return desired;
  const dot = desired.lastIndexOf('.');
  const stem = dot > 0 ? desired.slice(0, dot) : desired;
  const ext = dot > 0 ? desired.slice(dot) : '';
  for (let i = 2; i < 10000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/** 从文件名生成卡片标题（去掉扩展名和常见噪声前缀） */
export function captionFromPhotoName(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return stem.replace(/^[\s._-]+|[\s._-]+$/g, '').slice(0, 40) || 'A Memory';
}

/**
 * 拍立得下方的圣诞祝福，按卡片顺序依次取用，超出条数后从头循环。
 * 想换文案直接改这个数组即可，顺序与照片展示顺序一致。
 */
export const CHRISTMAS_WISHES: readonly string[] = [
  'Merry Christmas',
  '有我这么好的宝你就偷着乐吧',
  '周五周五，敲锣打鼓',
  '都给我找非洲之心',
  '快点来摸鱼！',
  '快点暴富养我！',
  '圣诞快乐 · 岁岁平安',
  '把星光和暖意送给你',
  '愿所有美好如约而至',
  '有你在，就是最好的圣诞',
  '平安喜乐，万事顺遂',
  '愿这个冬天暖意绵长',
  '圣诞快乐，爱你如初',
  '愿笑容常在，温暖常伴',
  'Merry Christmas · 2026',
];

/** 按卡片序号取一句圣诞祝福 */
export function christmasWish(index: number): string {
  const n = CHRISTMAS_WISHES.length;
  return CHRISTMAS_WISHES[((index % n) + n) % n] ?? 'Merry Christmas';
}

/**
 * 列出本地照片库里的图片。接口不可用（例如静态部署）时返回调用方传入的 `fallback`，
 * 以便静态站点展示随构建打包进来的 `user-photos/` 图片。
 */
export async function listLibraryPhotos(fallback: readonly LibraryPhoto[] = []): Promise<LibraryPhoto[]> {
  try {
    const response = await fetch(`${PHOTO_API_BASE}/list`, { cache: 'no-store' });
    if (!response.ok) return [...fallback];
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || !Array.isArray((data as { files?: unknown }).files)) {
      return [...fallback];
    }
    return (data as { files: LibraryPhoto[] }).files.filter(
      (item) => item && typeof item.name === 'string' && typeof item.url === 'string',
    );
  } catch {
    return [...fallback];
  }
}

/**
 * 把文件保存到本地照片库。接口不可用则返回空数组，调用方据此回退到纯内存展示。
 * 用 FormData 提交，字段名固定为 `files`，可一次传多张。
 */
export async function uploadLibraryPhotos(files: File[]): Promise<LibraryPhoto[]> {
  const body = new FormData();
  for (const file of files) body.append('files', file, file.name);
  const response = await fetch(`${PHOTO_API_BASE}/upload`, { method: 'POST', body });
  if (!response.ok) throw new Error(`上传失败：HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !Array.isArray((data as { files?: unknown }).files)) return [];
  return (data as { files: LibraryPhoto[] }).files;
}

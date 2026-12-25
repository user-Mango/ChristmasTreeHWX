/**
 * 本地照片库服务：给开发服务器和预览服务器挂三个接口，让「上传的图片」真正落到
 * 项目目录下的 `user-photos/`，而不是只存在浏览器内存里。
 *
 * - GET  /api/photos/list    列出目录里已有的图片（按修改时间倒序）
 * - POST /api/photos/upload  接收 multipart 表单，写入目录
 * - GET  /user-photos/<name> 读取图片（供页面加载）
 *
 * 目录位置由 Vite 的 `config.root` 推导（`root/user-photos`），项目挪到任何盘符、
 * 任何路径都自动跟着走，代码里没有绝对路径。浏览器本身不能写磁盘，所以这一步
 * 只能由本地服务完成；接口不可用时前端会回退到纯内存展示。
 */
import { createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import type { Connect, Plugin, PreviewServer, ViteDevServer } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MAX_PHOTO_BYTES,
  PHOTO_API_BASE,
  PHOTO_FILE_BASE,
  PHOTO_LIBRARY_DIR_NAME,
  isPhotoName,
  photoUrl,
  sanitizePhotoName,
  uniquePhotoName,
  type LibraryPhoto,
} from '../src/photos/photoLibrary';

type Server = ViteDevServer | PreviewServer;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/** 读完整的请求体；超过上限直接拒绝，避免大文件把内存吃满 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('文件过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function contentType(name: string): string {
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.bmp': return 'image/bmp';
    case '.avif': return 'image/avif';
    default: return 'application/octet-stream';
  }
}

function createHandlers(root: string): (req: IncomingMessage, res: ServerResponse, next: () => void) => void {
  const dir = resolve(root, PHOTO_LIBRARY_DIR_NAME);
  // 目录不存在就建好：用户放进来的图片和上传的图片共用这一处
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const listFiles = (): LibraryPhoto[] => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isPhotoName(entry.name))
      .map((entry) => {
        const stat = statSync(resolve(dir, entry.name));
        return { name: entry.name, url: photoUrl(entry.name), size: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  };

  return (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    // 列表
    if (req.method === 'GET' && pathname === `${PHOTO_API_BASE}/list`) {
      sendJson(res, 200, { files: listFiles() });
      return;
    }

    // 上传
    if (req.method === 'POST' && pathname === `${PHOTO_API_BASE}/upload`) {
      void (async () => {
        try {
          const raw = await readBody(req, MAX_PHOTO_BYTES * 8 + 1024 * 1024);
          const form = await new Request('http://localhost/api/photos/upload', {
            method: 'POST',
            headers: { 'content-type': req.headers['content-type'] ?? 'application/octet-stream' },
            body: raw,
          }).formData();
          const files = form.getAll('files').filter((value): value is File => value instanceof File);
          if (files.length === 0) {
            sendJson(res, 400, { error: '没有收到图片文件', files: [] });
            return;
          }
          const taken = new Set(listFiles().map((item) => item.name));
          const saved: LibraryPhoto[] = [];
          for (const file of files) {
            const safe = sanitizePhotoName(file.name);
            if (!safe) continue;
            if (file.size > MAX_PHOTO_BYTES) continue;
            const name = uniquePhotoName(taken, safe);
            taken.add(name);
            const bytes = Buffer.from(await file.arrayBuffer());
            const target = resolve(dir, name);
            // 防目录穿越：清理后的文件名必须是目录的直接子项
            if (target.slice(0, dir.length + 1) !== dir + sep && target !== dir) continue;
            writeFileSync(target, bytes);
            const stat = statSync(target);
            saved.push({ name, url: photoUrl(name), size: stat.size, mtime: stat.mtimeMs });
            console.log(`[照片库] 已保存 ${name}（${(bytes.length / 1024).toFixed(0)} KB）→ ${dir}`);
          }
          sendJson(res, 200, { files: saved });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn('[照片库] 保存失败：', message);
          sendJson(res, 500, { error: message, files: [] });
        }
      })();
      return;
    }

    // 读取单张图片
    if (req.method === 'GET' && pathname.startsWith(`${PHOTO_FILE_BASE}/`)) {
      const name = basename(pathname.slice(PHOTO_FILE_BASE.length + 1));
      if (!name || !isPhotoName(name)) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const target = resolve(dir, name);
      if (target.slice(0, dir.length + 1) !== dir + sep || !existsSync(target)) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const stat = statSync(target);
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType(name));
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Cache-Control', 'no-store');
      createReadStream(target).pipe(res);
      return;
    }

    next();
  };
}

/** 供 vite.config.ts 引用：`plugins: [photoLibrary()]` */
export function photoLibrary(): Plugin {
  // 端到端测试里关掉落盘：测试用的假图片不该污染用户准备的图像目录，
  // 前端拿不到列表接口时会自动回退到纯内存展示，原有测试行为不变。
  const disabled = process.env.AURORA_PHOTO_LIBRARY === '0';
  const attach = (server: Server): void => {
    if (disabled) return;
    // 直接注册在 HTTP server 上，先于 Vite 自己的静态与 SPA 回退中间件
    const middlewares = 'middlewares' in server ? server.middlewares : (server as ViteDevServer).middlewares;
    middlewares.use(createHandlers(server.config.root) as Connect.NextHandleFunction);
  };
  return {
    name: 'aurora:photo-library',
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

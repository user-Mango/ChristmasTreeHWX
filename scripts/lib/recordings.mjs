// 录屏相关的公共小工具：在 Playwright 的输出目录里找出刚录好的视频并复制到文档目录。
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 本文件在 scripts/lib/ 下，项目根目录是上两级
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.webm$/i.test(name)) out.push(path);
  }
  return out;
}

/**
 * 把 test-results/ 里最新的一段录屏复制为 docs/recordings/<name>.webm。
 * 返回目标路径；没有找到视频时返回 null（并给出提示）。
 */
export function keepLatestVideo(name) {
  const videos = walk(join(ROOT, 'test-results')).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const latest = videos[0];
  if (!latest) {
    console.warn('[录屏] test-results/ 里没有找到 .webm。录制视频需要 Playwright 的 ffmpeg：npx playwright install ffmpeg');
    return null;
  }
  const target = join(ROOT, 'docs', 'recordings', `${name}.webm`);
  mkdirSync(join(ROOT, 'docs', 'recordings'), { recursive: true });
  copyFileSync(latest, target);
  const seconds = Number((statSync(target).size / 1024 / 1024).toFixed(2));
  console.log(`[录屏] 已保存 ${target}（${seconds} MB）`);
  return target;
}

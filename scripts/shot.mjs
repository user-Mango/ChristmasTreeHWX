// 无头浏览器截图：用于在没有人工操作的情况下检查 WebGL 页面的渲染结果。
//   node scripts/shot.mjs <url> <输出.png> [--width 1600] [--height 900] [--wait 2500] [--chrome]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
// 位置参数：不以 -- 开头、且不是某个带值选项的参数值
const valueFlags = new Set(['--width', '--height', '--wait']);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && valueFlags.has(args[i - 1])));
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const url = positional[0];
const out = positional[1];
if (!url || !out) {
  console.error('用法: node scripts/shot.mjs <url> <out.png> [--width 1600] [--height 900] [--wait 2500] [--chrome]');
  process.exit(1);
}

const width = Number(flag('--width', '1600'));
const height = Number(flag('--height', '900'));
const wait = Number(flag('--wait', '2500'));

const candidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.error('未找到 Chrome / Edge');
  process.exit(1);
}

mkdirSync(dirname(resolve(out)), { recursive: true });
// --force-device-scale-factor=1 保证截图尺寸与 --window-size 一致
const chromeArgs = [
  '--headless=new',
  `--screenshot=${resolve(out)}`,
  `--window-size=${width},${height}`,
  '--force-device-scale-factor=1',
  '--hide-scrollbars',
  '--mute-audio',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  // 每次运行使用独立的临时配置目录，多个截图并发时互不干扰
  `--user-data-dir=${process.env.TEMP ?? '.'}\\zc-shot-profile-${process.pid}-${Date.now()}`,
  `--virtual-time-budget=${wait}`,
  url,
];

const run = spawnSync(browser, chromeArgs, { encoding: 'utf8', timeout: 120000 });
if (run.status !== 0) console.error(run.stderr?.slice(0, 2000));
if (!existsSync(resolve(out))) {
  console.error('截图失败（文件未生成）');
  process.exit(run.status ?? 1);
}
console.log(resolve(out));

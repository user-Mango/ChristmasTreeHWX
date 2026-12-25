// 演示录屏入口：先构建，再用 DEMO=1 运行 tests/e2e/demo.spec.ts，最后把视频存到 docs/recordings/。
//   npm run demo:record
// 视频里的手势是合成的手部关键点（不是真实摄像头），画面上一直有说明字幕。
import { spawnSync } from 'node:child_process';
import { keepLatestVideo } from './lib/recordings.mjs';

const run = (args, env = process.env) => {
  const result = spawnSync('npx', args, { stdio: 'inherit', shell: true, env });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

run(['vite', 'build']);
run(['playwright', 'test', 'tests/e2e/demo.spec.ts'], { ...process.env, DEMO: '1' });
keepLatestVideo('demo-synthetic-hands');

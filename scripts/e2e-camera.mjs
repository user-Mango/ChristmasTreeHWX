// 真实摄像头端到端测试的入口：先构建，再带着 E2E_CAMERA=1 运行 camera.spec.ts。
//   npm run e2e:camera                              # 用浏览器的默认摄像头
//   E2E_CAMERA_NAME=Integrated npm run e2e:camera   # 指定摄像头（设备名的一部分）
// 用单独的脚本而不是 npm script 里写环境变量，是为了在 Windows 与类 Unix 上行为一致。
// 设置 KEEP_VIDEO=1 时，把测试过程的录屏（真实摄像头画面）存到 docs/recordings/real-camera.webm。
import { spawnSync } from 'node:child_process';
import { keepLatestVideo } from './lib/recordings.mjs';

const run = (args, env = process.env) => {
  const result = spawnSync('npx', args, { stdio: 'inherit', shell: true, env });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

run(['vite', 'build']);
run(['playwright', 'test', 'tests/e2e/camera.spec.ts'], { ...process.env, E2E_CAMERA: '1' });
if (process.env.KEEP_VIDEO === '1') keepLatestVideo('real-camera');

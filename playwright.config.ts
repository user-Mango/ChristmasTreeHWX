import { defineConfig } from '@playwright/test';

/**
 * 浏览器端到端测试。默认使用系统已安装的 Chrome（不额外下载浏览器），
 * 通过 PW_CHANNEL=msedge 可切换到 Edge。
 *
 *   npm run e2e            先构建再对生产构建产物（vite preview）跑测试
 *   npm run e2e:dev        对开发服务器跑测试（需自行启动在 5199）
 */
const PORT = 4199;

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 120_000,
  // WebGL 场景较重，串行执行避免多页面争抢 GPU 导致帧率类断言抖动
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1600, height: 900 },
    channel: process.env.PW_CHANNEL === 'msedge' ? 'msedge' : 'chrome',
    launchOptions: {
      args: ['--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required'],
    },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: process.env.E2E_DEV
    ? undefined
    : {
        command: `npx vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
        // 不让测试上传的假图片写进用户的项目图像目录
        env: { AURORA_PHOTO_LIBRARY: '0' },
        url: `http://127.0.0.1:${PORT}`,
        reuseExistingServer: true,
        timeout: 60_000,
      },
});

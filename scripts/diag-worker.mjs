// Diagnose: is the tracking session really using the Worker in this build, and what does the console say?
// Usage: node diag-worker.mjs <baseUrl>
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const base = process.argv[2];
const root = fileURLToPath(new URL('..', import.meta.url));
const image = readFileSync(join(root, 'tests', 'fixtures', 'real-hands', 'fist.jpg')).toString('base64');
const dataUrl = `data:image/jpeg;base64,${image}`;

const browser = await chromium.launch({ channel: 'chrome', args: ['--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, permissions: ['camera'] });
await context.addInitScript(
  (src) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext('2d');
    const image = new Image();
    image.src = src;
    let tick = 0;
    const draw = () => {
      tick++;
      context.fillStyle = '#101418';
      context.fillRect(0, 0, 640, 480);
      if (image.complete && image.naturalWidth > 0) {
        const scale = Math.max(640 / image.naturalWidth, 480 / image.naturalHeight);
        const w = image.naturalWidth * scale;
        const h = image.naturalHeight * scale;
        context.drawImage(image, (640 - w) / 2, (480 - h) / 2, w, h);
      }
      context.fillStyle = '#ffffff';
      context.fillRect((tick * 9) % 620, 472, 12, 6);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const stream = canvas.captureStream(30);
      window.setInterval(draw, 33);
      draw();
      return stream;
    };
    // what does a classic worker see?
    window.__probe = awaitable;
    function awaitable() {
      return new Promise((resolve) => {
        const blob = new Blob([`let out = { window: typeof window, self: self === globalThis, importScripts: typeof importScripts, offscreen: typeof OffscreenCanvas, createImageBitmap: typeof createImageBitmap }; try { out.gl2 = !!new OffscreenCanvas(4, 4).getContext('webgl2'); } catch (e) { out.gl2 = 'err ' + e; } postMessage(out);`], { type: 'text/javascript' });
        const worker = new Worker(URL.createObjectURL(blob));
        worker.onmessage = (event) => { resolve(event.data); worker.terminate(); };
        worker.onerror = (event) => resolve({ error: event.message });
      });
    }
  },
  dataUrl,
);

const page = await context.newPage();
const logs = [];
page.on('console', (message) => logs.push(`[console.${message.type()}] ${message.text()}`));
page.on('pageerror', (error) => logs.push(`[pageerror] ${error.stack || error}`));
page.on('worker', (worker) => {
  logs.push(`[worker] created ${worker.url()}`);
});
await page.goto(`${base}/?skipIntro&q=medium`);
await page.waitForFunction(() => Boolean(window.__aurora), null, { timeout: 30000 });
console.log('worker globals:', JSON.stringify(await page.evaluate(() => window.__probe())));
await page.getByTestId('btn-guide-start').click({ timeout: 10000 });
await page.getByRole('button', { name: '启动摄像头' }).click();
const started = Date.now();
await page.waitForFunction(() => window.__aurora.snapshot().tracker === 'tracking', null, { timeout: 90000 });
console.log(`tracking after ${Date.now() - started} ms`);
await page.waitForTimeout(3000);
const state = await page.evaluate(() => {
  const session = window.__aurora.app.session;
  return {
    threaded: session.threaded,
    delegate: session.delegate,
    fellBack: session.fellBack,
    inferenceFps: session.inferenceFps,
    inferenceMs: session.inferenceMs,
    videoFps: session.videoFps,
    stride: session.stride,
    warmupMs: session.warmupMs,
    loadTimings: session.loadTimings,
    backendKind: session.backend?.kind,
    backendTimings: session.backend?.timings,
  };
});
console.log('session:', JSON.stringify(state));
console.log(logs.join('\n'));
await browser.close();

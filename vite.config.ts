/// <reference types="vitest/config" />
import { createHash } from 'node:crypto';
import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import { photoLibrary } from './scripts/vite-photo-library';

/**
 * 页面里不带 src 的内联脚本（启动说明：直接双击打开时告诉用户该怎么办）按内容哈希放行。
 * 只放行构建时页面里实际存在的那几段；其余任何内联脚本仍然被内容安全策略拒绝。
 * 浏览器按「标签之间的原文」计算哈希，所以这里必须对构建产物的最终文本计算。
 */
function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (match) => `'sha256-${createHash('sha256').update(match[1]).digest('base64')}'`,
  );
}

/**
 * 生产构建注入内容安全策略：页面只允许加载同源资源、只允许向同源发请求。
 * 这是「识别全程不出网」的第二道防线（第一道是 src/camera/NetworkGuard.ts）——
 * 即便依赖库内置了向第三方域名上报的逻辑，在这里也会被浏览器直接拒绝。
 * 开发模式下 Vite 的热更新需要内联脚本，所以只在构建时注入。
 */
function contentSecurityPolicy(): Plugin {
  return {
    name: 'aurora:content-security-policy',
    apply: 'build',
    transformIndexHtml(html) {
      const policy = [
        "default-src 'self'",
        ["script-src 'self' 'wasm-unsafe-eval'", ...inlineScriptHashes(html)].join(' '),
        "worker-src 'self' blob:",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
      ].join('; ');
      return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
    },
  };
}

export default defineConfig({
  base: '/HuWenxiBaby/',
  plugins: [contentSecurityPolicy(), photoLibrary()],
  // 多个开发服务器并行时各用独立的依赖预构建缓存，避免互相覆盖
  cacheDir: process.env.VITE_CACHE_DIR || 'node_modules/.vite',
  build: {
    target: 'es2022',
    // three 与 mediapipe 体积较大，属于正常体积，不按 500k 的默认阈值告警
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      // 主应用与手势验收页都进生产构建（dev/ 下的调试页不进），受同一份 CSP 保护
      input: { main: 'index.html', acceptance: 'acceptance.html' },
    },
  },
  server: {
    // 多个开发预览页（dev/*.html）与并行调试时需要访问子路径
    fs: { strict: false },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});

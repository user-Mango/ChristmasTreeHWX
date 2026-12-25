/**
 * 网络守卫：保证手势识别全程不出网。
 *
 * 背景：`@mediapipe/tasks-vision` 1.x 内置了使用情况上报——每个手势识别器实例创建后
 * 每 60 秒会向 `https://odml.pa.googleapis.com/v1/log` POST 一条指标（任务类型、操作系统、
 * 版本号、推理耗时统计；不含图像），关闭识别器时还会再冲一次。本项目承诺「画面与识别
 * 全部在本地完成、不向任何服务器发送请求」，所以在加载该库之前接管 `fetch` /
 * `XMLHttpRequest` / `sendBeacon`，只放行同源请求（wasm 运行时与模型也都是同源本地文件）。
 *
 * 上报请求第一次被拒后，这个识别器实例不再重试（真机实测：连续运行 135 秒，
 * 只在第 60 秒拦截到 1 次，关闭时 1 次）。
 */

type FetchLike = typeof fetch;

let restoreGuard: (() => void) | null = null;

function isAllowed(url: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return true;
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/** 安装守卫（幂等）。返回卸载函数。 */
export function installNetworkGuard(): () => void {
  if (restoreGuard) return restoreGuard;

  // 同一份代码也会在识别 Worker 里跑（那里没有 window，但有全局的 fetch / XMLHttpRequest）
  const scope = globalThis as unknown as { fetch: FetchLike };
  const originalFetch = scope.fetch.bind(globalThis);
  const guardedFetch: FetchLike = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!isAllowed(url)) {
      console.info('[隐私保护] 已拦截一个发往外部的请求：', url);
      return Promise.reject(new TypeError('NetworkGuard: 已阻止非同源请求'));
    }
    return originalFetch(input, init);
  };

  // XMLHttpRequest.open 在 lib.dom 里是重载签名（2 参数与 5 参数两种），这里用带可选参数的
  // 单一签名同时兼容两者；参数类型显式写全，避免实现里的参数被推断成 unknown
  type XhrOpen = (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) => void;
  const xhrOpen: XhrOpen = XMLHttpRequest.prototype.open;
  const guardedOpen: XhrOpen = function (method, url, async = true, username, password) {
    if (!isAllowed(String(url))) {
      console.info('[隐私保护] 已拦截一个发往外部的请求：', String(url));
      throw new TypeError('NetworkGuard: 已阻止非同源请求');
    }
    return xhrOpen.call(this, method, url, async, username, password);
  };

  // sendBeacon 只在窗口环境里有；Worker 里没有，而且 Navigator 是平台对象，不能硬写属性
  const beacon = typeof navigator !== 'undefined' ? navigator.sendBeacon?.bind(navigator) : undefined;
  let guardedBeacon: typeof navigator.sendBeacon | undefined;
  if (beacon) {
    guardedBeacon = (url, data) => {
      if (!isAllowed(String(url))) {
        console.info('[隐私保护] 已拦截一个发往外部的请求：', String(url));
        return false;
      }
      return beacon(url, data);
    };
    try {
      navigator.sendBeacon = guardedBeacon;
    } catch {
      // 某些环境里 Navigator 的属性不可写：CSP 的 connect-src 仍然是第二道防线
      guardedBeacon = undefined;
    }
  }

  scope.fetch = guardedFetch;
  XMLHttpRequest.prototype.open = guardedOpen;

  restoreGuard = () => {
    scope.fetch = originalFetch;
    XMLHttpRequest.prototype.open = xhrOpen;
    if (beacon && guardedBeacon) {
      try {
        navigator.sendBeacon = beacon;
      } catch {
        /* 同上 */
      }
    }
    restoreGuard = null;
  };
  return restoreGuard;
}

# 第三方组件与致谢 / Third-Party Notices

本文件列出项目直接依赖的第三方组件、模型与资源，以及参考过但没有引入代码的开源项目。
许可证信息核对自各依赖包内的 `package.json`（`license` 字段）与其仓库中的 LICENSE 文件，核对日期 2026-12-06。

## 运行时依赖（会进入浏览器端产物）

| 组件 | 版本 | 许可证 | 用途 | 项目中的使用方式 |
| --- | --- | --- | --- | --- |
| [three](https://github.com/mrdoob/three.js) | 0.187.0 | MIT | WebGL 渲染引擎（场景、后处理 EffectComposer / UnrealBloomPass、深度纹理） | 以 npm 包形式引入，未修改源码 |
| [@mediapipe/tasks-vision](https://github.com/google-ai-edge/mediapipe) | 1.3.0 | Apache-2.0 | 手部 21 关键点识别（HandLandmarker，WASM 在浏览器本地运行） | 以 npm 包形式引入；WASM 运行时文件从包内复制到 `public/mediapipe/wasm/`，随站点同源加载 |

### 关于 `@mediapipe/tasks-vision` 的内置使用情况上报

该库在创建识别器后会周期性地（每个识别器实例创建后每 60 秒一次，关闭时还会再发送一次）向
`https://odml.pa.googleapis.com/v1/log` POST 一条使用统计
（任务类型、操作系统、版本号、推理耗时分布等指标，**不包含摄像头画面**），库本身没有提供关闭选项。
以上周期与行为来自阅读库源码与真机实测（识别器连续运行 135 秒：第 60 秒 1 次，关闭时 1 次）。

本项目承诺「手势识别全部在本地完成、不向任何服务器发送请求」，因此做了两层拦截：

1. `src/camera/NetworkGuard.ts`：在加载该库之前接管 `fetch` / `XMLHttpRequest.open` / `navigator.sendBeacon`，
   只放行同源请求，发往外部的请求会被拒绝并记录在控制台；
2. 生产构建注入内容安全策略（`vite.config.ts`）：`connect-src 'self'`，由浏览器再拦一层。

拦截效果有自动化测试覆盖（`tests/e2e/acceptance.spec.ts` 与 `tests/e2e/app.spec.ts`）。

## 手部关键点模型

| 资源 | 来源 | 许可证 | 说明 |
| --- | --- | --- | --- |
| `public/models/hand_landmarker.task`（约 7.8 MB） | Google MediaPipe 官方发布的预训练模型（`https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`），由 `scripts/sync-assets.mjs` 在安装时下载 | **未能核实** | 该模型文件单独分发，发布位置没有随附许可证文本。本项目仅把它作为输入数据在浏览器本地加载与使用，不修改；如需商用，请自行向模型发布方确认授权条款 |

## 字体

| 资源 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| [@fontsource/playfair-display](https://github.com/fontsource/fontsource)（Playfair Display 字体） | 5.3.0 | 字体为 SIL Open Font License 1.1；打包仓库为 MIT | 「Merry Christmas」粒子标题的字形采样 |

界面中的中文使用系统字体（PingFang SC / Microsoft YaHei / Noto Sans SC 回退），不分发字体文件。

## 开发与测试依赖（不进入浏览器端产物）

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| [vite](https://github.com/vitejs/vite) | 8.4.1 | MIT | 开发服务器与生产构建 |
| [vitest](https://github.com/vitest-dev/vitest) | 5.1.2 | MIT | 单元测试与回放测试 |
| [typescript](https://github.com/microsoft/TypeScript) | 5.9.3 | Apache-2.0 | 类型检查 |
| [@types/three](https://github.com/three-types/three-types) | 0.187.0 | MIT | three 的类型声明 |
| [@playwright/test](https://github.com/microsoft/playwright) | 1.65.2 | Apache-2.0 | 浏览器端到端测试与录屏（使用系统已安装的 Chrome / Edge，不下载浏览器） |

## 参考过的开源项目（仅调研，未引入任何代码）

任务书要求调研以下三个 GitHub 项目。结论是**只借鉴了判定思路与参数范围，没有复制或改写其中的代码**：

| 项目 | 许可证情况 | 借鉴的思路 |
| --- | --- | --- |
| [ppongtong/gesture-particle](https://github.com/ppongtong/gesture-particle) | 仓库中没有 LICENSE 文件；README 声称 MIT。授权状态不明确，因此不使用其代码 | 用手掌张合程度连续驱动粒子扩散范围的交互方式 |
| [leonardo-carnevalli/hand-gesture-3d](https://github.com/leonardo-carnevalli/hand-gesture-3d) | MIT | 手势驱动的 3D 物体操作；捏合阈值的量级参考 |
| [dilip324/interactive-3d-hand-particles](https://github.com/dilip324/interactive-3d-hand-particles) | 仓库中没有 LICENSE 文件；README 里有一行「MIT License」，没有许可证正文 | 手部关键点与粒子交互的演示形态 |

调研详情见 `docs/tech-research.md`。

## 本项目自己的代码

`src/`、`dev/`、`scripts/`、`tests/` 下的源码为本项目原创实现，依赖的上表组件均以 npm 包形式使用，未修改其源码。

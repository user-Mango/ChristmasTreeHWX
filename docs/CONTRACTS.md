# 开发契约（所有并行模块共同遵守）

> 本文件面向项目内的开发者 / 协作 agent。它规定模块边界、共享 API、编码约定与验证方式。
> **只修改属于你自己的目录**；需要改共享文件时在最终汇报里提出，不要直接改。

## 1. 技术栈（已安装，版本固定）

| 依赖 | 版本 | 说明 |
|---|---|---|
| three | 0.187.0 | `import ... from 'three'`，后期处理在 `three/addons/postprocessing/*` |
| @mediapipe/tasks-vision | 1.3.0 | HandLandmarker；wasm 与模型已本地化到 `public/` |
| vite | 8.4.1 | `npm run dev` 启动 |
| typescript | 5.9.3 | strict + `noUnusedLocals` + `noUnusedParameters` |
| vitest | 5.1.2 | `npm test`，测试文件放 `tests/**/*.test.ts` |
| @fontsource/playfair-display | 5.3.0 | OFL 字体，`import '@fontsource/playfair-display/900.css'` |

**禁止**：修改 `package.json`、执行 `npm install`、引入新的依赖、从网上复制来源不明 / 许可不明的代码。需要新依赖就在汇报里说明。

## 2. 目录归属

| 目录 | 归属 | 内容 |
|---|---|---|
| `src/core/` | 主控 | 类型、画质预设、数学工具、色板 |
| `src/gesture/types.ts` `src/camera/types.ts` `src/photos/types.ts` `src/ui/types.ts` | 主控 | **模块间数据契约，只读** |
| `src/particles/treeShape.ts` `burstTimeline.ts` `contracts.ts` | 主控 | 树的几何、爆发时间线、驱动接口，只读 |
| `src/scene/` `src/runtime/` `src/app/` `src/text/` `src/audio/` | 主控 | 场景管理、相机轨道、循环、集成 |
| `src/particles/ParticleTree.ts` `treeLayout.ts` `shaders.ts` | 粒子树 | GPU 粒子系统 |
| `src/particles/SpiralBuilder.ts` `TreeStar.ts` `Ornaments.ts` `EnergyCore.ts` `src/effects/GroundRings.ts` | 螺旋构建 | 彗星、光带、树顶星、装饰物、能量核心、地轨 |
| `src/effects/AuroraSky.ts` `StarField.ts` `Mountains.ts` `Ground.ts` `Snowfall.ts` | 环境 | 极光、星空、山脉、地面、雪 |
| `src/photos/`（types.ts 除外） | 照片 | 卡片、交互、默认画作 |
| `src/ui/`（types.ts 除外） | UI | 控制面板、摄像头预览、手势说明、样式 |
| `src/camera/`（types.ts 除外） `src/gesture/`（types.ts 除外） `tests/gesture/` | 手势 | 摄像头、MediaPipe、分类、滤波、状态机 |
| `dev/` | 各自的预览页 | `dev/<模块>.html` + `dev/<模块>.ts`，不进正式构建 |

## 3. 场景约定

- 世界坐标：地面 `y = 0`，树沿 `+Y` 向上，相机默认在 `+Z` 一侧。单位约等于「米」。
- 树的尺寸全部来自 `src/particles/treeShape.ts`（`TREE`、`treeHeight`、`envelopeRadius`、`branchPoint`、`spiralPoint`、`strandCometT`、`BUILD_TIMELINE`）。
- 爆发时间线全部来自 `src/particles/burstTimeline.ts`（`BURST_TIMELINE`、`burstPhase`、`BURST_GLSL`）。
- 相机：`SceneManager.rig`（`theta` 方位角、`phi` 极角、`radius` 距离，焦点 `TREE_CENTER = (0, 3.7, 0)`），默认距离 15.5、垂直视场角 42°。

### 色彩空间（很重要）
管线是：场景以 **线性 HDR** 渲染到浮点目标 → 景深/暗角 → UnrealBloom（阈值 0.62）→ ACES 色调映射 → sRGB 输出。
- 自定义着色器里写的 `vec3` 字面量是**线性值**。深空黑要用 `vec3(0.004, 0.008, 0.03)` 这个量级，`0.3` 在屏幕上已经是很亮的中灰蓝。
- 颜色统一从 `src/core/palette.ts` 取；经 `THREE.Color` 传入 uniform 时已是线性值。
- 需要被 Bloom 点亮的像素，亮度要 **大于 1**（例如粒子核心 1.5～3.0），否则只是变白不会发光。
- 贴图（照片等）设置 `texture.colorSpace = THREE.SRGBColorSpace`。
- 加色混合的粒子：`transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending`。

### 光照（已在场景里，直接用）
`SceneManager.lights`：`hemisphere`（天青 / 深蓝）、`star`（树顶暖色点光）、`auroraFill`（冷色补光）、`key`（朝向相机方向的平行光）。标准材质可以直接被照亮。

## 4. 代码规范

- TypeScript 严格模式；未使用的变量 / 参数会报错（不用的参数用 `_` 前缀）。
- 每个模块实现 `SceneModule`（见 `src/core/types.ts`）：自己创建 `object3D`，**不**把自己 `add` 进场景，由集成方挂载。
- 所有 GPU 资源在 `dispose()` 中释放（geometry / material / texture / renderTarget）。
- 注释用中文，解释「为什么」而不是复述代码；密度参考 `src/core/` 与 `src/scene/` 里已有的文件。
- 粒子位置等视觉随机性必须用 `mulberry32(seed)`（`src/core/math.ts`）保证可复现，方便截图对比。
- 粒子数量只从 `QualityPreset` 读取（`src/core/quality.ts`），不要写死；实现 `setQuality()` 以支持运行时切换。
- 帧率无关的缓动用 `damp(current, target, lambda, dt)`。

## 5. 开发与自检工具

### 启动开发服务器（每个模块用自己的端口和缓存目录）
```bash
VITE_CACHE_DIR=node_modules/.vite-<模块名> npx vite --host 127.0.0.1 --port <端口> --strictPort
```
端口分配：粒子树 5173 · 螺旋构建 5174 · 环境 5175 · 照片 5176 · UI 5177 · 手势 5178 · 主控 5190。用完（结束工作前）停掉自己的服务器。

### 预览页（harness）
每个模块在 `dev/<模块>.html` + `dev/<模块>.ts` 写一个独立预览页，使用 `dev/kit.ts`：
```ts
import { createHarness } from './kit';
const h = createHarness({ title: '粒子树' });
const module = new ParticleTree(h.quality);
h.add(module.object3D);
h.onTick((dt, t) => module.update(dt, t));
```
URL 参数：`?q=high|medium|low` 画质 · `?t=秒` 先快进再出图 · `?cam=方位角,极角,距离` 相机 · `?orbit=1` 缓慢环绕。鼠标拖动旋转、滚轮缩放已内置。左上角 HUD 显示 fps / 档位 / GL 渲染器。

### 截图与排错
```bash
# 实时运行 5 秒后截图，并打印控制台日志 / 异常 / 着色器编译错误；--eval 可读取页面状态
node scripts/probe.mjs "http://127.0.0.1:5173/dev/particles.html?t=3" --out <png 路径> --wait 5000 --eval "({fps: window.__fps})"

# 虚拟时间快进截图（更快，适合批量出图）
node scripts/shot.mjs "<url>" "<png>" --width 1600 --height 900 --wait 4000
```
截图保存到 `C:\Users\20748\AppData\Local\Temp\zc-shots\<模块名>\`，用 Read 工具查看图片。**每次改着色器后都要用 probe 检查控制台**——着色器编译失败只会打印在控制台里。

### 类型检查
```bash
npm run typecheck      # 全项目；只需关注你自己目录下的报错，其他目录可能仍在开发中
```

## 6. 质量标准

- 目标作品是「视觉惊艳的、可被真实手势控制的粒子艺术」，不是入门 Demo。**页面能显示 ≠ 完成**。
- 每个模块交付前必须：在 1600×900 下截图自检 **至少 3 轮**（默认状态、运动中、极端参数），对比参考效果描述主动调整，直到自己认为足够好看。
- 交付汇报里附上：你实际看过的截图路径、每轮调整了什么、还有哪些不满意的地方。

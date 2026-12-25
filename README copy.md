# 极光粒子圣诞树 · Aurora Particle Christmas Tree

> 一棵由数万颗粒子构成的 3D 圣诞树，立在极光、雪山与星空之下。伸出双手，用摄像头识别的手势把它散成星河、聚合成树，捏合手指就能唤出一张照片。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E20.19%20%7C%7C%20%3E%3D22.12-3c873a)](package.json)
[![Three.js](https://img.shields.io/badge/three.js-0.187-black)](https://threejs.org/)
[![MediaPipe](https://img.shields.io/badge/MediaPipe-HandLandmarker-0097a7)](https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker)

![圣诞树](docs/screenshots/tree.png)

纯前端项目：没有后端、没有数据库，摄像头画面与手势识别**全部在浏览器本地完成**，不上传任何服务器。

## 特性

- **GPU 粒子圣诞树**：4.8 万颗粒子全部在 GPU 上运行（`BufferGeometry` + `Points` + 自定义着色器），带枝层结构、螺旋光带、树顶星与装饰球，配合景深、泛光与 ACES 色调映射
- **真实手势交互**：MediaPipe HandLandmarker 本地推理 → One Euro 滤波 → 手势状态机，握拳聚合、张手散开、捏合看照片、挥手爆发
- **后台线程推理**：识别跑在 Web Worker 里，主线程每帧只递一张 `ImageBitmap`，推理再慢也卡不住画面
- **形态转换**：树 ↔ 星河是连续可调的形变，粒子沿螺旋彗星轨迹逐颗飞入，散开时绕盘面较差自转，形成真正的旋涡星系
- **拍立得照片系统**：照片环绕树缓慢公转，捏合随机放大展示、张开手收回；支持上传本地照片并写入磁盘
- **场景氛围**：极光天空、星空、雪山、金色地轨、飘雪、偶发流星
- **自适应画质**：启动时按显卡自动选档，运行中根据帧率自动升降（高 / 中 / 低三档），核显也能流畅跑

| 散成星河 | 手势面板 |
| --- | --- |
| ![星河](docs/screenshots/galaxy.png) | ![手势面板](docs/screenshots/camera-panel.png) |

| 照片展示 | 开场构建 |
| --- | --- |
| ![照片展示](docs/screenshots/photo-focus.png) | ![开场](docs/screenshots/intro-3-tree-forming.png) |

## 快速开始

环境要求：Node.js `^20.19.0 || >=22.12.0`、npm；浏览器使用 Chrome / Edge（需要 WebGL2）。

```bash
npm install        # 安装依赖；同时把 MediaPipe wasm 复制到 public/，并检查手部关键点模型
npm run dev        # 开发服务器 → http://127.0.0.1:5173
```

```bash
npm run build      # 类型检查 + 生产构建，输出到 dist/
npm run preview    # 本地预览生产构建 → http://127.0.0.1:4173
```

**Windows 用户**可以直接双击 `start.bat`：自动装依赖、起本地服务器、等服务器就绪后用 Chrome 打开页面。

> **不要直接双击 `index.html`。** 浏览器禁止页面从 `file://` 加载这个应用，摄像头也只在 `localhost` / `https://` 下可用。直接从磁盘打开时，页面会显示一段说明与启动方法。
>
> 摄像头是**可选**的：没有摄像头也能完整体验，鼠标拖拽旋转、滚轮缩放、界面按钮提供了等价操作。

运行时不请求任何第三方域名，可完全离线使用。

## 操作方式

### 手势（点右上角「启动摄像头」并授权后生效）

| 手势 | 效果 |
| --- | --- |
| 握拳 | 粒子聚合成完整的圣诞树 |
| 张开手掌 | 粒子散开，化成星河；张开 ↔ 握拳连续控制扩散程度 |
| 拇指与食指捏合 | 随机展示一张照片并放大到眼前；**张开手即收回** |
| 双手拉开 / 靠近 | 放大 / 缩小照片或整个场景 |
| 移动手掌（不捏合） | 左右旋转、上下倾斜场景 |
| 快速挥手 | 触发能量爆发，粒子沿挥手方向扩散 |

- 扩散带迟滞：只有识别为「张开手掌」才开始散开，自然放松、指向、比 V 不会把树误散
- 同时最多追踪两只手；正在捏合的手优先作为操作手
- 右上角预览窗实时显示骨骼、手势状态与张合程度，可关闭骨骼显示
- 多摄像头时可用 `?camera=名称关键词` 指定设备（如 `?camera=Integrated`）
- 光线充足、手掌距镜头 30～80 cm、掌心朝向镜头时识别最稳定

### 鼠标 / 触摸

- 拖动空白处旋转，滚轮缩放
- 悬停照片高亮；按住拖动即抓取，松开放回
- 单击照片进入独立展示，单击空白处或按 `Esc` 退出

### 键盘

| 按键 | 功能 | 按键 | 功能 |
| --- | --- | --- | --- |
| `T` | 聚合成树 | `R` | 重播开场动画 |
| `G` | 散成星河 | `M` | 音乐开关 |
| `B` | 触发一次爆发 | `S` | 截图（PNG） |
| `Esc` | 退出照片展示 | | |

### 界面按钮

启动 / 关闭摄像头、骨骼显示开关、上传照片、重播开场、树 / 星河切换、爆发、音乐、截图、画质档位、手势指南。

## 素材与资源位置

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| **用户照片** | `user-photos/` | 仓库自带一组示例照片（拍立得风格素材）。也可以把 JPG / PNG / WebP / GIF / BMP / AVIF 放进去，刷新即出现在树上（按修改时间取最新 12 张）；页面点「上传照片」同样会写入这个目录。静态部署时这份目录里的图片会随构建一起打包，展示的也是它们（见「部署」） |
| 默认示例卡片 | `src/photos/defaultArtwork.ts` | 目录为空时展示的 6 张程序化生成的拍立得插画（Canvas 绘制，非位图） |
| 手势识别模型 | `public/models/hand_landmarker.task` | 约 7.8 MB，已随仓库提供；缺失时 `npm run assets` 会重新下载 |
| MediaPipe wasm 运行时 | `public/mediapipe/wasm/` | 构建产物的一部分，运行时从同源加载，不访问外网 |
| 文档截图 | `docs/screenshots/` | README 引用的所有截图 |
| 演示录像 | `docs/recordings/` | **不进仓库**（体积原因），可用 `npm run demo:record` 重新生成 |

照片展示规则：目录里有图时只展示用户的图；最多同时 12 张（超出时最旧的一张缩回树心退场）；卡片永远清晰——绕到树后时通过独立掩码通道跳过景深虚化。

## 项目结构

```
index.html / acceptance.html     主应用 / 手势验收页
src/
  main.ts                        入口
  app/                           App 装配与接线、BuildDirector 开场时间线
  scene/                         渲染器与后处理、相机 rig、景深、拾取控制
  particles/                     粒子树、树形几何、螺旋构建、树顶星、装饰球、能量核心、着色器
  effects/                       极光天空、星空、山脉、地面、金色地轨、雪花、流星
  text/                          粒子标题「Merry Christmas」
  photos/                        拍立得卡片系统、轨道排布、默认插画
  gesture/                       手势分类、One Euro 滤波、状态机、控制器（纯逻辑，可在 Node 回放）
  camera/                        摄像头管理、MediaPipe 封装、Worker 推理、追踪会话、网络守卫
  audio/                         WebAudio 合成的圣诞音乐
  ui/                            界面组件与样式
  core/                          类型契约、数学工具、画质档位、延迟回放、图层
  tools/                         手势验收器（纯逻辑）
dev/                             各模块的可视化调试页（不进生产构建）
scripts/                         资源同步、浏览器探针与截图、性能测量、Vite 照片库插件
tests/                           单元测试、回放测试、浏览器端到端测试
docs/                            技术调研、模块契约、验收报告、截图
public/                          wasm 运行时、手部关键点模型
```

## 部署

纯静态项目，`npm run build` 产出的 `dist/` 可直接托管在 GitHub Pages、Vercel、Netlify、对象存储 + CDN 或自建 nginx 上。

- **必须 HTTPS**：`getUserMedia` 只在安全上下文可用（`https://` 或 `localhost`）。静态托管平台自带证书；自建服务器需自配 TLS，否则「启动摄像头」不可用（鼠标、键盘操作不受影响）
- **照片落盘的差异**：「上传照片保存到 `user-photos/`」由 Vite 插件提供的本地接口实现，只在 `npm run dev` / `npm run preview` 下存在。部署成纯静态站点后接口不存在，应用改为展示**构建时随 `user-photos/` 一起打包进来的图片**（把你的图片放进 `user-photos/` 后重新 `npm run build` 即可替换默认示例卡片）；访客在页面上「上传照片」仍可用，但只在本次会话内有效，不会报错。需要访客持久上传时，把 `scripts/vite-photo-library.ts` 的接口搬到正式后端即可
- **子路径部署**：挂在 `https://example.com/tree/` 时，在 `vite.config.ts` 设置 `base: '/tree/'` 后重新构建
- **模型文件**：`public/models/hand_landmarker.task` 已随仓库提交，部署产物自带，无需外网

## 画质与性能

| 档位 | 树粒子 | 螺旋粒子 | 星星 | 雪花 | 极光层 | 像素比上限 | 景深 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 高 | 48000 | 6000 | 7000 | 4500 | 4 | 1.75 | 开 |
| 中 | 26000 | 3500 | 4500 | 2800 | 3 | 1.25 | 关 |
| 低 | 12000 | 1500 | 2400 | 1200 | 2 | 1 | 关 |

- 启动时依据 GPU 渲染器与 CPU 核心数**自动选择初始档位**（核显通常落到中 / 低），之后按帧率自动升降：持续低于 34 FPS 降档，持续高于 57 FPS 升档
- 手动指定：`?q=high` / `?q=medium` / `?q=low`；界面上也能切
- 摄像头开启时主动限帧（无手 60 FPS、有手约 33 FPS），把显卡让给识别；`?renderfps=N` 调整上限（`0` 不限）
- 景深（DOF）每帧要做 6 次全屏模糊，是中低档默认关闭它的原因；照片卡片通过独立掩码通道保持清晰

其它调试参数：`?skipIntro` 跳过开场、`?tracker=inline` 强制主线程推理（默认后台线程）。

## 测试

```bash
npm test            # 单元测试 + 回放测试（Node 环境，无需浏览器与摄像头），共 240 条
npm run e2e         # 构建后用系统 Chrome 跑端到端测试
npm run e2e:footage # 真实手部照片 → 真实 MediaPipe 模型 → 分类器（不需要摄像头）
npm run e2e:camera  # 真实摄像头端到端（需要摄像头）
npm run typecheck   # 仅类型检查
```

手势相关的端到端测试不依赖摄像头：用参数化合成的手部关键点，走与真实摄像头完全相同的手势管线驱动页面。

## 隐私

- 摄像头默认关闭，只有用户点击并授权后才打开
- 画面与识别全部在浏览器本地完成；上传的照片只写入**本机**的 `user-photos/`，不会上传到任何网站
- 仓库里的 `user-photos/` 只包含项目自带的示例素材；换成你自己的照片后，注意是否要一并提交（可在 `.gitignore` 中排除）
- `@mediapipe/tasks-vision` 内置一条向 Google 发送使用统计的行为；项目在加载该库前用 `src/camera/NetworkGuard.ts` 接管网络请求（只放行同源），生产构建额外注入 `connect-src 'self'` 的 CSP，两端都有自动化测试守护

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 打开页面一片空白 / 只看到说明 | 直接用 `file://` 打开了。请用 `npm run dev` 或 `start.bat` |
| 「启动摄像头」无反应 | 页面不是 `https://` 或 `localhost`；或浏览器未授予权限 |
| 识别很慢、状态栏提示显卡被占用 | 关掉同时运行的游戏 / 录屏 / 另一个 3D 页面 |
| 部署后还是显示内置插画 | `user-photos/` 为空或放图后没有重新 `npm run build`（静态部署只认构建时打包进去的照片，见「部署」） |
| 核显上仍偏卡 | 用 `?q=low` 强制低档；或告诉我你的显卡型号，画质档位还能再调 |

更多技术细节见 [模块契约](docs/CONTRACTS.md)、[技术调研](docs/tech-research.md)、[验收报告](docs/acceptance-report.md)。

## 贡献

欢迎 Issue 与 PR。提交前请确保：

```bash
npm run typecheck && npm test && npm run build
```

都不报错。代码风格跟随现有文件（中文注释、显式类型、纯逻辑与渲染分离）。

## 许可证

本项目以 [MIT License](LICENSE) 开源。第三方依赖、模型授权状态与参考项目见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

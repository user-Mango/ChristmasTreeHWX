# 手势控制 3D 粒子：开源方案技术调研

> 调研日期：2026-12-06　｜　面向项目：极光粒子圣诞树（Vite + TypeScript + three@0.187.0 + @mediapipe/tasks-vision@1.3.0）
> 性质：**只读调研**。未创建或修改任何项目源码，未执行任何从网上下载的代码（下载内容只作为文本阅读）。

**可信度标记**（全文通用）：

| 标记 | 含义 |
|---|---|
| 〔已核实〕 | 直接读到了原始文件 / 官方响应 / 包内类型定义，可按第 1 节的路径复查 |
| 〔分析〕 | 基于已核实事实做的推断或工程建议，不是文档原文 |
| 〔未能核实〕 | 本次读不到、打不开或无法在不运行代码的前提下确认 |

---

## 0. 结论速览

1. **手势子系统选型建议：以仓库 2（hand-gesture-3d，MIT）的分层为主干**——「几何特征 → 规则分类 → 迟滞 → 时间防抖」，再加仓库 3 的连续量思路和仓库 1 的短窗口挥手检测。仓库 1、3 **没有 LICENSE 文件**，按 `docs/CONTRACTS.md`「禁止复制许可不明的代码」的要求，只能借鉴思路、自行实现。
2. **三个仓库都没有 GPU 粒子实现**。它们全部是 CPU 逐粒子更新 `Float32Array` 再上传 `BufferAttribute`，粒子数 1 万～1.8 万，**都没有** GPGPU / 着色器 morph，也**都没有**真正的 Bloom 后处理（靠加法混合叠亮）。粒子侧可借鉴的只有「形态目标函数」和「只改目标、让插值自然过渡」的思路。
3. **MediaPipe 1.3.0 的 `HandLandmarker` 公共签名自 0.10.3 起完全一致**，1.3.0 没有 HandLandmarker 层面的破坏性变更。真正要注意的是三件事：
   - 用 `result.handedness`，不要用 `handednesses`（0.10.14 起已标 `@deprecated`）；
   - 1.3.0 **移除了** `FilesetResolver.isSimdSupported()` 和 `vision_wasm_nosimd_internal.*`（照搬旧版复制脚本会找不到文件）；
   - 1.0.0 起包内**内置了向 Google 的指标上报**（图像不上传，但需在隐私说明里告知并取得同意）。
4. **handedness 的左右方向必须真机确认一次**。现行官方文档与包内类型定义的说法（「对应被摄者的手；传入水平镜像图像会反转标签」）与流传的旧说法（「假定输入已镜像，未镜像需交换」）**方向相反**，而项目契约 `src/gesture/types.ts` 的注释采用的是旧说法。详见 6.8。
5. **UnrealBloomPass 用法**：`RenderPass → UnrealBloomPass → OutputPass` 顺序，`renderer.toneMapping` 必须设置（项目已定为 ACES，阈值 0.62）。阈值作用在**线性 HDR 亮度**上，要发光的像素线性亮度需明显超过阈值。

---

## 1. 调研方法与可复查材料

| 对象 | 途径 | 本地落点（只读副本） |
|---|---|---|
| 三个 GitHub 仓库的元数据与文件树 | `api.github.com`（`github.com` 网页直连超时） | `C:\Users\20748\AppData\Local\Temp\zc-research\<分支>__<仓库名>\` |
| 三个仓库的源码 | `raw.githubusercontent.com` | 同上，已按文件树逐个校验大小一致 |
| MediaPipe 1.3.0 包 | 直接阅读项目 `node_modules\@mediapipe\tasks-vision\` | 包内 `vision.d.ts`、`vision_bundle.mjs`、`wasm\`、`README.md`、`LICENSE`、`NOTICE` |
| MediaPipe 历史版本对比 | npm registry 元数据 + `cdn.jsdelivr.net` 取 0.10.3～1.2.0 的 `vision.d.ts` 与 bundle 文本 | `…\zc-research\mp-versions\` |
| MediaPipe 官方源码 | 仓库已迁移到 `google-ai-edge/mediapipe`（`google/mediapipe` 永久重定向） | `…\zc-research\mp-versions\mp-src\` |
| MediaPipe 官方文档 | `developers.google.com` 直连与 WebFetch 均超时，改用 `webReader` 成功读取 | 见 6.14 |
| three 0.187.0 | 直接阅读项目 `node_modules\three\`（`examples/jsm/postprocessing/*`、`shaders/*`、`src/renderers/`） | — |
| three 官方文档与示例 | `threejs.org` 可直连 | `…\zc-research\three-docs\` |
| 官方模型文件 | `storage.googleapis.com` HEAD 请求 + 存储桶清单接口 | — |

仓库元数据（2026-12-06 经 `api.github.com` 查询）：

| 仓库 | 默认分支 | 主要语言 | Stars / Forks | 提交数 | 创建时间 | 最后推送 |
|---|---|---|---|---|---|---|
| ppongtong/gesture-particle | `master` | HTML | 2 / 2 | 7 | 2026-03-24 | 2026-03-29 |
| leonardo-carnevalli/hand-gesture-3d | `main` | TypeScript | 1 / 0 | 6 | 2026-10-13 | 2026-10-13 |
| dilip324/interactive-3d-hand-particles | `main` | HTML | 0 / 0 | 2 | 2026-09-04 | 2026-09-04 |

三个仓库的运行效果、帧率、手感**均未实际运行**〔未能核实〕，以下所有评价都基于阅读源码。

---

## 2. 三个开源项目逐项调研

### 2.1 ppongtong/gesture-particle

**许可证**：仓库内**没有 LICENSE 文件**（GitHub API `license` 字段为 `null`）〔已核实〕。README 末尾仅有一行 `License` / `MIT`，没有完整许可证文本，也没有版权人署名。

**形态**：单文件 `index.html`（41,331 字节），全部逻辑在一个 `<script type="module">` 里；另有 README、favicon、.gitignore。无 `package.json`、无测试、无 CI。

**技术栈**〔已核实，`index.html` 第 214～224 行〕：

- **旧版 MediaPipe Hands solutions**（不是 Tasks Vision）：`@mediapipe/hands@0.4.1646424915`、`@mediapipe/camera_utils@0.3.1640029074`、`@mediapipe/drawing_utils@0.3.1620248257`，经 jsdelivr 以全局脚本加载。
- three **0.160.0**，经 importmap 指向 jsdelivr 的 `three.module.js`。
- MediaPipe 选项：`maxNumHands: 1`、`modelComplexity: 1`、`minDetectionConfidence: 0.75`、`minTrackingConfidence: 0.55`；摄像头 640×480。

**手势判据**〔已核实，第 656～679 行〕：

| 手势 | 判据 | 阈值 |
|---|---|---|
| 手指是否伸直 | `tip.y < pip.y - 0.03`（食指 8/6、中指 12/10、无名指 16/14、小指 20/18） | 0.03（归一化坐标，**只看 y**） |
| 捏合 | 拇指尖 4 与食指尖 8 的二维距离 `< 0.06` | 0.06（画面宽度的 6%，**未按手掌大小归一化**） |
| 握拳 | 伸直手指数 = 0 | — |
| 张开 | 伸直手指数 ≥ 4 | — |
| 指向 | 仅食指伸直 | — |
| 剪刀手 | 食指 + 中指伸直 | — |
| 挥手 | 最近 5 帧手掌位置位移 `> 6` 个世界单位 | 世界坐标换算：x × 82、y × 55 |

判据的顺序是：先判捏合（优先级最高），再按伸直手指数分类，其余组合归为 `default`。

**挥手**〔已核实，第 760～783 行〕：命中后给所有粒子一个方向脉冲（x 方向系数 0.18、y 方向 0.12），脉冲每帧 ×0.82 衰减；命中帧会**跳过**手势分类。

**抖动过滤**：只有对手掌位置做一次 `lerp`（系数 0.18）〔已核实，第 757～758 行〕。关键点本身不平滑，没有 One Euro Filter。手离开画面后位置每帧 ×0.97 回到原点。

**状态切换**〔已核实，第 402～406、786～803 行〕：稳定缓冲 `STAB = 4`——新手势要与上一帧连续相同 4 次才提交（即手势首次出现后，第 5 次检测结果才生效）。**没有**迟滞、**没有**最短持续时间、分类层**没有**置信度阈值。

**双手**：`maxNumHands: 1`，只取 `multiHandLandmarks[0]`，完全没有使用 handedness，没有双手缩放 / 旋转。

**粒子**〔已核实，第 232～247、605～646 行〕：

- 10,000 个粒子，**CPU 弹簧-阻尼**：`SPRING_K = 0.052`、`DAMPING = 0.87`、`NOISE = 0.004`，每帧遍历写 `Float32Array`，再标记 `needsUpdate` 上传。
- 自定义 `ShaderMaterial`：顶点着色器按距离缩放点精灵（`aSize * 320 / -mv.z`）；片元着色器用两段 `smoothstep` 画「亮核 + 光晕」；`AdditiveBlending` + `depthWrite: false`。
- 形态（都是「目标位置」的生成函数）：球面（Fibonacci 均匀分布）、随机散射（进入模式时**只生成一次**并缓存）、螺旋旋涡、网格正弦波面、全部塌缩到手心（±0.4 抖动）、跟随手的旋转云、待机时的呼吸球。
- 手势 → 形态：握拳→球、张开→散射、指向→旋涡、剪刀手→波面、捏合→塌缩、其它→跟随。

**录制 / 回放 / 测试**：无。

**代码质量与安全**〔已核实〕：

- 外链只有 jsdelivr CDN、`github.com`（作者链接）、`ai.google.dev`（品牌链接）；无混淆代码；**没有**上传摄像头画面的逻辑。
- 页面一加载就请求摄像头，没有用户点击和隐私提示。
- 第一次 `getUserMedia` 的返回流没有保存也没有停止，随后 `Camera` 工具又开一路〔分析：资源管理瑕疵〕。
- 全局监听 `click` / `touchstart`，首次任意点击即启动 Web Audio 合成器。
- README 与代码有出入：README 的手势表没有列 `default → FLOW` 和待机模式；README 说「4 帧」，实际需连续 4 帧匹配（第 5 次检测生效）。

### 2.2 leonardo-carnevalli/hand-gesture-3d

**许可证**：**MIT**〔已核实，`LICENSE` 为标准 MIT 全文，`Copyright (c) 2026 Leonardo Carnevalli`；`package.json` 也声明 `"license": "MIT"`〕。

**技术栈**〔已核实，`package.json` 与 `package-lock.json`〕：Next.js 16.4.0、React 19.3.0、TypeScript strict、Tailwind 4、**three ^0.186.1（锁定 0.186.1）**、**@mediapipe/tasks-vision ^1.1.0（锁定 1.1.0）**、Vitest、Playwright、GitHub Actions。三个仓库里**只有它用的是新版 Tasks Vision**。

**MediaPipe 用法**〔已核实，`src/input/sources.ts`〕：

- `FilesetResolver.forVisionTasks("/mediapipe/wasm")`，wasm 在 `predev` / `prebuild` 时从 `node_modules` 复制到 `public/mediapipe/wasm`。
- `HandLandmarker.createFromOptions(fileset, { baseOptions: { modelAssetPath, delegate }, runningMode: "VIDEO", numHands: 2, minHandDetectionConfidence: 0.6, minHandPresenceConfidence: 0.6, minTrackingConfidence: 0.5 })`。
- **GPU 优先**：`create("GPU").catch(() => create("CPU"))`。
- 推理调度：在 `requestAnimationFrame` 里，`video.readyState < 2` 或 `video.currentTime === lastVideoTime` 时跳过（**每个新视频帧只推理一次**），timestamp 用 rAF 回调的 `now`。
- 结果转成「视图空间」：`x → 1 - x`，同时把 `Left ↔ Right` 交换，只在 `mediapipe-adapter.ts` 一处完成。

**手势判据**〔已核实，`src/gesture/features.ts`、`classifier.ts`〕：

| 量 | 定义 | 数值 |
|---|---|---|
| 距离 | `hypot(dx·aspect, dy, dz·aspect)`（先做**宽高比较正**） | — |
| 手掌尺寸 | 腕 0 到中指根 9 的距离 | 作为归一化单位 |
| 伸直度 | `(指尖到腕距离 / 关节到腕距离 - 0.85) / (1.2 - 0.85)`，截断到 0～1 | 卷曲 0.85、伸直 1.2 |
| 捏合距离 | 拇指尖 4 到食指尖 8 的距离 / 手掌尺寸 | 进入 < 0.30，退出 > 0.45 |
| 伸展距离 | 食指尖 8 到腕 0 的距离 / 手掌尺寸 | 捏合时要求 > 1 |
| 伸直阈值 | 伸直度 ≥ 0.5 视为伸直 | 0.5 |

分类规则按「从特殊到一般」排序：捏合 → 握拳 → 指向 → 张开 → `none`。其中捏合有一条关键附加条件：**拇指与食指接触，且（食指尖离手掌足够远，或有其它手指伸直）**——因为握拳时拇指本来就贴在食指上，这条条件把「握拳」和「捏合」区分开。

置信度：阈值处为 0.5、标准姿态为 1，最终再乘以检测器的 score。

**手势集合**：`none | open | fist | pinch | point`——与本项目契约 `src/gesture/types.ts` 的 `GestureLabel` **完全相同**。**没有挥手**（README 自述「暂无深度手势」）。

**抖动过滤**〔已核实，`one-euro.ts`、`smoother.ts`〕：**One Euro Filter**，每只手的 21 个关键点 × x/y/z 各一个滤波器（63 个标量滤波器）。

- 参数：**`minCutoff: 1.2`、`beta: 8`、`dCutoff: 1`**（注释写明按 30～60 Hz、归一化到 0～1 的关键点调的）。
- 两个相同 timestamp 时直接返回上一值（避免除零）。
- 单测断言：静止时输出方差 < 原始的 25%；阶跃后 200 ms 输出 > 0.85。

**状态切换**〔已核实，`debouncer.ts`、`engine.ts`〕：

- **迟滞与防抖是分开的两层**：捏合的进入 / 退出阈值分离（0.30 / 0.45）；在此之上，任何手势变化都要**连续保持 90 ms** 才替换稳定手势。
- 检测器 score < 0.6 的手直接丢弃。
- 手离开画面后该手的滤波器和防抖状态全部清空，重新入场时从 `none` 开始（不会带着旧的「抓取」状态回来）。

**双手**〔已核实，`engine.ts`、`actions.ts`〕：

- 取 score 最高的两只手；如果两只手被检测器标成同一侧，按腕部 x 坐标分左右。
- 双手都捏合时进入双手模式：**按 handedness 排序而不是按屏幕位置**（交叉双手不会让旋转角跳半圈）；距离做宽高比较正；缩放 = 当前帧距离 / 上一帧距离（增量比值）；旋转 = 两帧角度差，并用 `atan2(sin, cos)` 归到 (−π, π]。
- 张开手掌保持 800 ms 触发一次重置；握拳拖动按位移量旋转（整幅画面宽度对应 2π）。
- 动作只在**手势切换的边沿**触发（捏合开始时选择一次，之后只悬停）。

**粒子**：**没有粒子系统**〔已核实，`src/scene/props.ts`、`stage.ts`〕。场景是三个 mesh 道具（二十面体、环面纽结、石头）。场景侧用帧率无关的指数平滑 `k = 1 - exp(-12·dt)`（`dt` 上限 100 ms）向目标位姿靠拢；`ACESFilmicToneMapping`；无 Bloom。

**录制 / 回放 / 测试**〔已核实〕：

- 录制格式为 JSON：`{ version: 1, aspect, frames: [{ t, hands: [{ handedness, score, landmarks: [[x, y, z] × 21] }] }] }`，坐标保留 4 位小数。
- 摄像头和回放实现同一个 `FrameSource` 接口，引擎不知道数据来自哪里。
- 合成手：用手势模板（手大小为单位）放置、旋转、缩放，叠加可复现的种子噪声。
- 6 个提交进仓库的 fixture（张开保持、指向悬停、捏合选择、握拳拖动、双手缩放、带噪声的完整演示），并有测试检查 fixture 是否与生成定义漂移。
- 单测覆盖：滤波器、防抖、分类器（**双手 × 3 种旋转 × 2 种尺寸 × 3 种宽高比**，共 36 种组合）、引擎、动作映射、录制格式校验。
- Playwright 端到端（桌面 + 手机视口，软件 WebGL），另有「摄像头被拒绝」的回退测试。

**CI 实际结果**〔已核实，`api.github.com` Actions 接口〕：只有 1 次运行（2026-10-13）——`check` 作业**成功**（lint、typecheck、Vitest、build 全过），`e2e` 作业**失败**于 `Run npm run e2e` 这一步。失败的具体断言〔未能核实〕（未取日志）。README 的「限制」一节也自述：只用录制的假手做过端到端验证，阈值没有在真实手掌数据上调过。

**代码质量与安全**〔已核实〕：模块边界清晰（手势引擎是纯 TypeScript，不依赖 DOM / three / MediaPipe）；摄像头只在用户点击后才开启，首屏卡片写明「帧在本设备分析、不上传」；录制只在用户点击后下载到本机；无可疑外链、无混淆。

### 2.3 dilip324/interactive-3d-hand-particles

**许可证**：仓库内**没有 LICENSE 文件**（GitHub API `license` 字段为 `null`）〔已核实〕。README 写了一行 `MIT License`，无许可证正文。

**形态**：单文件 `index.html`（51,430 字节）+ README（3,269 字节）。无 `package.json`、无测试。

**技术栈**〔已核实，`index.html` 第 539～542 行〕：

- three **r128**：cdnjs 的全局脚本 `three.min.js` + jsdelivr 上 `three@0.128.0/examples/js/` 的旧版非模块 `OrbitControls`（两个 CDN 混用）。
- **旧版 MediaPipe Hands solutions**，且 **CDN 路径没有锁定版本**：`@mediapipe/hands/hands.js`、`@mediapipe/camera_utils/camera_utils.js`。
- MediaPipe 选项：`maxNumHands: 2`、`modelComplexity: 1`、`minDetectionConfidence: 0.55`、`minTrackingConfidence: 0.55`。

**手势判据**〔已核实，第 1110～1135 行〕：**不是离散手势，而是一个连续量「Hand Tension」**：

- 取 5 个指尖（4、8、12、16、20）到中指根（9 号点）的三维距离之和的平均值，除以手掌尺寸（腕 0 到中指根 9 的距离）。
- 线性映射 `(比值 - 0.80) / (1.95 - 0.80)` 并截断到 0～1；代码注释称握拳约 0.50～0.85、张开约 1.55～2.30 以上。
- **没有捏合检测，没有挥手检测**。距离里虽然带了 z，但 x / y 没有做宽高比较正。

**抖动过滤**：关键点完全不平滑；只对输出做 `lerp`（缩放 / 扩散 0.08，旋转 0.05，粒子形态 0.055）。这些 `lerp` 没有乘帧间隔〔分析：帧率变化时手感会变〕。

**状态切换**：没有离散状态，因此也没有防抖、迟滞、最短持续时间。

**双手**〔已核实，第 1138～1188、1345～1358 行〕：`maxNumHands: 2`，但**不使用 handedness**——按检测数组的下标分配（第 0 只手控制扩散、第 1 只手控制整体缩放）。README 声称「左手控制扩散、右手控制缩放」，与代码不符。代码里算了两手距离 `handsDistance`，但从未使用。

**粒子**〔已核实，第 550～558、1382～1418 行〕：

- 18,000 个粒子，**CPU** 每帧 `位置 += (动态目标 - 位置) × 0.055`。
- `PointsMaterial` + 程序生成的径向渐变贴图 + `AdditiveBlending`；**没有自定义着色器**、没有 GPGPU、没有 Bloom。
- 动态目标 = 模板坐标 + 沿径向偏移（扩散量 × 6.5 + 每粒子相位的正弦微动）。
- 5 个程序化模板（爱心、花、土星、佛像、烟花），切换模板时整体重新随机生成，靠插值形成 morph。
- `particleVelocities`、`targetPositions` 两个数组分配后未使用（死代码）。

**录制 / 回放 / 测试**：无。

**代码质量与安全**〔已核实〕：

- 外链只有 cdnjs 与 jsdelivr；无混淆；没有上传摄像头画面的逻辑。
- 页面一加载就请求摄像头，无隐私说明；`getUserMedia` 失败只在控制台 `warn`。
- 手部骨架连接表与官方不一致：多了 `[0, 9]`、少了 `[0, 17]`，共 22 条（官方 21 条）。
- README 有乱码、有未闭合的代码块和重复段落；声称的「捏合」手势在代码里不存在。

---

## 3. 逐项对比表

| 维度 | ① gesture-particle | ② hand-gesture-3d | ③ interactive-3d-hand-particles |
|---|---|---|---|
| 许可证 | **无 LICENSE 文件**（README 一行 MIT） | **MIT**（完整 LICENSE） | **无 LICENSE 文件**（README 一行 MIT） |
| 默认分支 | `master` | `main` | `main` |
| Stars / 提交数 | 2 / 7 | 1 / 6 | 0 / 2 |
| 最后推送 | 2026-03-29 | 2026-10-13 | 2026-09-04 |
| 主要语言 | HTML（单文件） | TypeScript（Next.js） | HTML（单文件） |
| MediaPipe | 旧版 Hands 0.4（CDN） | **Tasks Vision 1.1.0**（npm） | 旧版 Hands（**CDN 未锁版本**） |
| three | 0.160.0（importmap） | 0.186.1 | r128（全局脚本） |
| 手臂数量 | 1 | 2 | 2 |
| 握拳判据 | 四指均不伸直（`tip.y < pip.y - 0.03`） | 四指伸直度均 < 0.5 | 连续量，比值 < 0.80 饱和 |
| 张开判据 | 伸直手指数 ≥ 4 | 四指伸直度均 ≥ 0.5 | 连续量，比值 > 1.95 饱和 |
| 捏合判据 | 拇指-食指二维距离 < 0.06（未归一化） | 距离 / 手掌尺寸 < 0.30，且需食指离掌 | **无** |
| 挥手判据 | 5 帧位移 > 6 世界单位 | **无** | **无** |
| 尺度 / 旋转不变性 | 无（只看 y，受手部旋转影响） | 有（以手掌尺寸归一化 + 宽高比较正） | 尺度有、宽高比无 |
| 平滑 | 手掌位置 `lerp` 0.18 | **One Euro**：minCutoff 1.2 / beta 8 / dCutoff 1，逐关键点逐轴 | 仅输出端 `lerp`（帧率相关） |
| 防抖 | 连续 4 帧匹配 | 连续保持 90 ms | 无 |
| 迟滞 | 无 | 捏合进入 0.30 / 退出 0.45 | 无 |
| 最短持续时间 | 无 | 张开保持 800 ms 才重置 | 无 |
| 置信度阈值 | 仅 MediaPipe 层（检测 0.75 / 跟踪 0.55） | 检测器 score ≥ 0.6；置信度 = 分类置信度 × score | 仅 MediaPipe 层（0.55 / 0.55） |
| handedness | 未使用 | 使用并集中做镜像适配 | 未使用（按下标分配） |
| 双手缩放 / 旋转 | 无 | 有：距离比值 + 角度差，按手性排序 | 无（死代码） |
| 粒子数 | 10,000 | **无粒子** | 18,000 |
| 粒子更新 | CPU 弹簧-阻尼 | — | CPU 线性插值 |
| GPU 粒子 / GPGPU | 无 | 无 | 无 |
| 着色器 | 自定义点精灵（亮核 + 光晕） | 标准材质 | `PointsMaterial` + 贴图 |
| Bloom 后处理 | 无（加法混合） | 无 | 无（加法混合） |
| 形态数量 | 7（含待机 / 跟随） | — | 5 |
| 录制 / 回放 | 无 | **有**（JSON + 回放源） | 无 |
| 单元测试 | 无 | **有**（6 个测试文件） | 无 |
| 端到端测试 | 无 | 有（CI 上**失败**） | 无 |
| CI | 无 | 有（1 次运行：check 成功、e2e 失败） | 无 |
| 摄像头开启时机 | 页面加载即开 | 用户点击后 | 页面加载即开 |
| 隐私说明 | 无 | 有（首屏 + README） | 无 |
| 可疑外链 / 混淆 / 上传画面 | 无 / 无 / 无 | 无 / 无 / 无 | 无 / 无 / 无 |

---

## 4. 可借鉴做法清单

> 以下按本项目契约 `src/gesture/types.ts` 的字段对应说明。「契约字段」一栏的语义以调研当日读到的文件为准。

### 4.1 手势判据

| 做法 | 来源 | 具体做法 | 对应契约字段 |
|---|---|---|---|
| 以手掌尺寸归一化 | ② | 所有点间距离都除以「腕 0 → 中指根 9」的长度。这样手离镜头远近不影响阈值 | 全部判据 |
| 宽高比较正 | ② | 算距离前把 x、z 分量乘以画面宽高比。MediaPipe 的 x、y 是分别按宽、高归一化的，16:9 画面里手会被横向压扁 | 全部判据 |
| 伸直度用「距离比」而不是「y 坐标」 | ② | 伸直度 = 指尖到腕距离 / 关节到腕距离，0.85 以下算卷曲、1.2 以上算伸直，中间线性过渡。与手的朝向无关，手横过来也不会失效 | `openness`、`gesture` |
| 连续张开量 | ③（思路）+ ②（实现） | ③ 把 5 个指尖到中指根（9 号点）的平均距离除以手掌尺寸，作为连续量；② 对四指伸直度取平均。③ 把拇指也算进去，而拇指姿态变化大〔分析：只取四指更稳〕 | `openness` |
| 捏合连续量 | ② | 捏合量 = 拇指尖到食指尖距离 / 手掌尺寸 | `pinch` |
| 「握拳不是捏合」 | ② | 捏合成立需同时满足：距离足够小，**且**食指尖离手掌足够远（> 1 个手掌尺寸）或另有手指伸直 | `pinching`、`gesture` |
| 短窗口挥手 | ①（思路） | 保留最近若干帧位置，用窗口首尾位移判定。① 用固定帧数和未归一化的世界单位〔分析：建议改为固定时间窗（如 120～160 ms）、位移除以手掌尺寸，并用速度归一化方向〕 | `burst` 事件、`vx/vy/speed` |
| 分类规则从特殊到一般 | ② | 先判最具体的（捏合），再判一般的（握拳、张开），模糊姿态落到 `none`，不要强行归类 | `gesture` |

### 4.2 平滑

- **One Euro Filter 逐关键点、逐轴独立**（②）：每只手 63 个标量滤波器；起始参数 **`minCutoff 1.2`、`beta 8`、`dCutoff 1`**〔已核实〕。② 的单测给出了这两条可量化的验收标准：静止时输出方差降到原始的 1/4 以下；阶跃后 200 ms 输出达到 0.85 以上。可直接作为本项目滤波器的测试断言〔分析〕。
- **滤波在分类之前**（②）：先平滑关键点，再提取特征、分类。这样分类器输入稳定，不需要在分类层再做多数表决。
- **时间间隔为 0 或负时保持上一值**（②）：避免同一帧被处理两次时出现除零。
- **渲染端再做一层帧率无关的缓动**（②）：`k = 1 - exp(-λ·dt)`，② 用 λ = 12。这样手势逻辑无需为了平滑而增加延迟〔分析：本项目契约已有 `damp()`，语义相同〕。
- ①、③ 的 `lerp` 系数不乘 `dt`，帧率变化时手感会变，不建议照搬〔分析〕。

### 4.3 状态切换

- **迟滞与防抖分成两层，各管一件事**（②）：迟滞管「边界处不来回跳」（进入 0.30 / 退出 0.45）；时间防抖管「偶尔一帧误判不改变状态」（新手势连续保持 90 ms）。两者不能互相替代。
- **防抖用时间而不是帧数**（②）：① 用「连续 4 帧」，在 15 fps 和 60 fps 摄像头上的延迟相差 4 倍；② 用 90 ms，与帧率无关。
- **动作在切换边沿触发**（②）：捏合开始时只触发一次选择，之后只更新位置；重置类动作每次进入手势只触发一次。对应契约的 `pinchStart` / `pinchEnd` / `gesture` 事件〔分析〕。
- **「离开再回来」要清空状态**（②）：手离开画面后滤波器和防抖计时全部重置，避免带着旧的抓取状态回来。
- **用时间阈值实现「保持」语义**（②）：张开保持 800 ms 才触发重置，中途松开则重新计时。

### 4.4 双手

- **handedness 的镜像适配只写在一处**（②，`mediapipe-adapter.ts`）：坐标翻转（`x → 1 - x`）和标签交换放在同一个函数里，下游全部使用「用户视角」的坐标和手性。方向是否需要交换见 6.8 的真机验证建议。
- **两只手被标成同一侧时的兜底**（②）：取 score 最高的两只；若标签相同，按腕部 x 坐标分左右。
- **双手缩放用「帧间比值」而不是「绝对距离」**（②）：缩放量 = 当前帧两手距离 / 上一帧距离，连乘即可；不依赖初始距离标定。注意本项目契约 `pinchZoom.scale` 的语义是「相对进入双手模式时的距离比值，进入瞬间为 1」〔分析：实现时把进入瞬间的距离记为基准即可，比帧间连乘更不容易累积漂移〕。
- **两手距离同样要做宽高比较正**（②）：否则纵向拉开和横向拉开的缩放不一样。
- **按手性而不是屏幕位置排序**（②）：两手交叉时不会跳变。它依赖手性标签正确，这正是 6.8 必须先确认方向的原因。
- ①、③ 都没有可借鉴的双手逻辑。

### 4.5 粒子

- **只更新「目标位置」，让插值完成过渡**（①、③）：手势变化时只重算目标数组，粒子靠弹簧（①）或线性插值（③）自然流向新形态，不需要专门的过渡动画状态机〔分析：这一思路可以直接搬到着色器里做两组目标间的插值〕。
- **随机形态只在进入时生成一次**（①）：散射目标在进入模式时生成并缓存，不会每帧重新随机导致抖动。
- **形态生成函数可移植**（①）：Fibonacci 球面（均匀）、螺旋（角度 = 序号比例 × 28π + 时间 × 2.5）、网格正弦波面。这些是纯数学公式，与渲染方式无关〔分析：属于通用算法，可自行实现〕。
- **每次手势切换带一个新色调**（①）：每种形态对应一个色相，调色板逐帧插值过渡；每个粒子再带一个固定的小色相偏移（±7%），避免整体是一片死板的纯色。
- **片元着色器的「亮核 + 光晕」**（①）：两段 `smoothstep` 叠加，核心过曝、边缘柔和。注意①是靠加法混合模拟发光；本项目有真正的 Bloom，核亮度按 `docs/CONTRACTS.md` 应取线性值 1.5～3.0。
- **〔分析〕三个仓库都没有 GPU 粒子实现**，聚合 / 扩散 / 爆发的 GPU 侧写法没有可直接参考的代码。1 万粒子用 CPU 每帧更新在这些 Demo 里可行，但本项目目标是 GPU 粒子，不应采用「CPU 逐粒子 + 每帧上传」的路线。

### 4.6 工程与测试

- **手势引擎做成纯 TypeScript**（②）：不 import DOM、three、MediaPipe，只吃 `{ t, hands: [{ handedness, score, landmarks }] }`，吐稳定手势。这样可以在 Node 里测试，也被回放源驱动。本项目契约已规定 `GestureController.update()` 是纯函数式的，与此一致。
- **统一的数据源接口**（②）：摄像头和回放实现同一个接口，引擎和 UI 不知道区别。`?replay=demo` 可在没有摄像头的机器上演示和截图。
- **「录制 → fixture → 回归测试」闭环**（②）：
  - 录制：把每帧的 `{ t, hands }` 以 4 位小数存成 JSON，由用户主动点击下载；
  - 合成：用姿态模板 + 位置 / 旋转 / 缩放 + 种子噪声生成可控的测试序列（噪声 0.004）；
  - 回归：每个 fixture 对应一条期望的「手势时间线」（例如 `["none", "open", "pinch", "open"]`），再加一条「带噪声的完整演示」断言全程没有闪烁；
  - 漂移检测：测试里重新生成 fixture 并与提交的文件比对，防止有人手改。
- **不变性测试**（②）：对手势模板做双手 × 3 种旋转 × 2 种尺寸 × 3 种宽高比的遍历，断言每种组合都分类正确。本项目分类器可以照此写一轮。
- **每个新视频帧只推理一次**（②）：`video.currentTime` 没变就跳过。30 fps 的摄像头在 60 Hz 屏幕上不会跑 60 次推理。
- **HUD 低频更新**（②）：状态快照每 125 ms 推一次给 UI，而不是每帧。
- **鼠标 / 触摸走同一套动作**（②）：没有摄像头时也有可用的操作方式；摄像头被拒绝时有明确文案和回退。

### 4.7 隐私与安全

- **摄像头在用户点击后才开启，并在首屏说明数据去向**（②）。①、③ 都是页面加载即请求摄像头，不建议学。
- **wasm 与模型本地化到同源 `public/`**（②）：不从 CDN 加载可执行脚本。本项目已经这样做（见 6.9、6.10）。
- **需要在界面和交付文档中告知指标上报**（见 6.12）：这是 1.0.0 起包内置的行为。三个参考项目里只有② 用到了 1.x，而它的 README「Privacy」一节声称「没有统计，唯一的网络请求是应用本身、WASM 运行时和模型文件」〔已核实〕——它锁定的 tasks-vision 1.1.0 的 bundle 里**含有**指标上报端点〔已核实〕，两者存在出入（运行时是否必然发出请求〔未能核实〕）。本项目应当把这一点写进隐私说明。

---

## 5. 不适合直接复用的部分及原因

| 对象 | 原因 |
|---|---|
| ①、③ 的任何源码 | **没有 LICENSE 文件**。README 里一句「MIT」不构成完整的授权文本；按 `docs/CONTRACTS.md` 的要求不得复制。只借鉴思路、自行实现。 |
| ① 的伸直判据（只看 y） | 手掌一旋转就失效，且阈值是画面比例，手离远了阈值相对变大、容易误判 |
| ① 的捏合阈值 0.06 | 未按手掌尺寸归一化：手离镜头远时容易误触发，离得近时捏不出来 |
| ① 的挥手阈值（5 帧 / 6 世界单位） | 依赖帧率与画面尺寸，无法迁移到别的分辨率 |
| ③ 的全部判据与双手逻辑 | 实现粗糙：无捏合、无防抖、无平滑；双手按数组下标分配，与 README 描述不符；骨架连接表有误；CDN 未锁版本 |
| ③ 的粒子写法 | `PointsMaterial` + 每帧 CPU 全量更新，与本项目 GPU 粒子路线不符 |
| ② 的 Next.js / React 外壳 | 与本项目技术栈无关；只需要它的 `src/gesture/` 与 `src/input/` 两处的思路 |
| ② 的 wasm 复制脚本 | 脚本复制 4 个文件，其中 `vision_wasm_nosimd_internal.*` 在 **1.3.0 已不存在**（见 6.11）。本项目 `public/` 里的 4 个文件是正确且完整的 |
| ② 的阈值数值本身 | 作者自述「阈值来自关键点几何，没有在真实手掌数据上调过」，且其 e2e 在 CI 上失败。数值可作**起点**，需用真机 + 录制回放重新调 |
| ② 的 handedness 处理 | 作者自述未用真实摄像头验证；其假设的方向与现行官方文档相反（见 6.8） |
| ② 的 MIT 代码 | 许可证允许复用，但复用时**必须保留版权声明和许可证全文**。本项目的手势集合与② 相同，若直接移植其 `features.ts` / `classifier.ts` / `one-euro.ts`，需在交付文档中列出归属 |

---

## 6. MediaPipe Tasks Vision 1.3.0 API 速查

> 本节事实来自项目内已安装的包：`C:\Users\20748\Desktop\Christmas tree\node_modules\@mediapipe\tasks-vision\`。压缩后的 `vision_bundle.mjs` 只作为文本检索，未执行。

### 6.1 包信息〔已核实〕

| 项 | 值 |
|---|---|
| 版本 | `1.3.0`（npm `latest` 标签即 1.3.0，发布于 2026-12-03；`nightly` 为 `1.3.1-rc.20261205`） |
| 许可证 | `Apache-2.0`（`package.json`；`LICENSE` 为 Apache 2.0 全文，218 行） |
| 入口 | `module` / `browser` → `vision_bundle.mjs`；`require` → `vision_bundle.cjs`；类型 → `vision.d.ts`（3,026 行） |
| 子路径导出 | `./vision_bundle.js`、`./vision_wasm_internal.js`、`./vision_wasm_internal.wasm`、`./vision_wasm_module_internal.js`、`./vision_wasm_module_internal.wasm` |
| 包类型 | `"type": "module"` |
| 运行时导出 | 共 20 个：`DrawingUtils, FaceDetector, FaceLandmarker, FilesetResolver, GestureRecognizer, HandLandmarker, HolisticLandmarker, ImageClassifier, ImageEmbedder, ImageSegmenter, ImageSegmenterResult, InteractiveSegmenter, InteractiveSegmenterLegacy, InteractiveSegmenterLegacyResult, MPImage, MPMask, ObjectDetector, PoseLandmarker, TaskRunner, VisionTaskRunner`（均为类；接口和类型只在 `.d.ts` 里） |

### 6.2 `FilesetResolver`〔已核实，`vision.d.ts` 第 735～796 行〕

```ts
static forVisionTasks(basePath?: string, useModule?: boolean): Promise<WasmFileset>;
```

- 1.3.0 只有 5 个静态方法：`forVisionTasks`、`forTextTasks`、`forAudioTasks`、`forDecisionTasks`、`forRetrievalTasks`，签名完全相同。
- **不存在** `forNpmTasks` / `forCDNTasks` / `forLocalFiles`：在 0.10.3、0.10.14、0.10.21、0.10.35、1.0.0～1.3.0 的类型定义与 bundle 里都检索不到〔已核实〕。0.10.3 之前的版本〔未能核实〕。
- **`isSimdSupported()` 在 1.3.0 被移除**（0.10.3～1.2.0 都有）。
- 返回的 `WasmFileset`（未导出的接口）：`{ wasmLoaderPath, wasmBinaryPath, assetLoaderPath?, assetBinaryPath? }`。

内部实现〔已核实，bundle 文本〕：

| `useModule` | `wasmLoaderPath` | `wasmBinaryPath` |
|---|---|---|
| `false`（默认） | `${basePath}/vision_wasm_internal.js` | `${basePath}/vision_wasm_internal.wasm` |
| `true` | `${basePath}/vision_wasm_module_internal.js` | `${basePath}/vision_wasm_module_internal.wasm` |

- `basePath` 省略时为 `""`，即从站点根目录加载。包内 README 的示例是 `"https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm"`（不带末尾斜杠）。
- 默认模式下，加载器脚本是通过插入 `<script crossorigin="anonymous">` 加载的〔已核实，bundle〕。因此 wasm 目录需要与页面**同源**，或服务器返回 CORS 头。

### 6.3 `HandLandmarker` 与选项〔已核实，`vision.d.ts` 第 943～1065 行〕

类成员：

| 成员 | 签名 |
|---|---|
| `static HAND_CONNECTIONS` | `Connection[]`（`{ start: number; end: number }`） |
| `static createFromOptions` | `(wasmFileset, options: HandLandmarkerOptions) => Promise<HandLandmarker>` |
| `static createFromModelBuffer` | `(wasmFileset, modelAssetBuffer: Uint8Array \| ReadableStreamDefaultReader) => Promise<HandLandmarker>` |
| `static createFromModelPath` | `(wasmFileset, modelAssetPath: string) => Promise<HandLandmarker>` |
| `setOptions` | `(options) => Promise<void>`；只改传入的字段，显式传 `undefined` 可恢复默认值 |
| `detect` | `(image, imageProcessingOptions?) => HandLandmarkerResult`（仅 `IMAGE` 模式） |
| `detectForVideo` | `(videoFrame, timestamp: number, imageProcessingOptions?) => HandLandmarkerResult`（仅 `VIDEO` 模式） |
| `close` | `() => void`（继承自基类） |

构造函数是 `private`，只能经静态工厂创建。

`HandLandmarkerOptions`（继承 `VisionTaskOptions` → `TaskRunnerOptions`）：

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `baseOptions.modelAssetPath` | `string` | — | 模型地址；与 `modelAssetBuffer` **只能设一个**（两个都设会抛错） |
| `baseOptions.modelAssetBuffer` | `Uint8Array \| ReadableStreamDefaultReader` | — | 模型二进制 |
| `baseOptions.delegate` | `"CPU" \| "GPU"` | CPU | 未设置或非 `"GPU"` 都按 CPU |
| `canvas` | `HTMLCanvasElement \| OffscreenCanvas` | 自动创建 | 见 6.7 |
| `runningMode` | `"IMAGE" \| "VIDEO"` | `"IMAGE"` | 类型里**只有这两个值**（Web 端没有 `LIVE_STREAM`） |
| `numHands` | `number` | `1` | 最多检测的手数 |
| `minHandDetectionConfidence` | `number` | `0.5` | 手掌检测置信度下限 |
| `minHandPresenceConfidence` | `number` | `0.5` | 「手存在」置信度下限；低于它会重新触发手掌检测，否则走轻量跟踪 |
| `minTrackingConfidence` | `number` | `0.5` | 相邻两帧手部包围框的 IoU 阈值；跟踪失败才重新做手部检测 |

后三项的语义依据官方文档「Configuration options」表〔已核实，见 6.14〕。

### 6.4 `detectForVideo` 的返回结构〔已核实〕

```ts
interface HandLandmarkerResult {
  landmarks: NormalizedLandmark[][];   // [手][21 点]，x/y 按画面宽高归一化，z 与 x 同量级
  worldLandmarks: Landmark[][];        // [手][21 点]，单位米，原点在手心几何中心
  handedness: Category[][];            // [手][类别]
  handednesses: Category[][];          // @deprecated，与 handedness 是同一个数组
}
interface Category { score: number; index: number; categoryName: string; displayName: string; }
interface NormalizedLandmark { x: number; y: number; z: number; visibility: number; presence?: number; }
```

- 取第 i 只手的标签：`result.handedness[i]?.[0]?.categoryName`（`"Left"` 或 `"Right"`）与 `.score`。标签文件 `handedness.txt` 只有两行：`Left`、`Right`〔已核实，官方仓库〕。
- `landmarks[i]`、`worldLandmarks[i]`、`handedness[i]` 的下标一一对应同一只手。
- 每次调用都会新建结果对象和数组（`this.landmarks = []` 后再包装返回），上一帧拿到的引用不会被下一次调用改写〔已核实，bundle 与官方 `hand_landmarker.ts`〕。
- `handedness` 与 `handednesses` 指向同一个数组，两个名字都能用，但 `handednesses` 带弃用标记（TypeScript 编辑器会画删除线）。

### 6.5 timestamp 的单调性〔已核实到文案，未运行〕

- **JS 层不检查 timestamp**；检查在原生层（wasm）。
- `vision_wasm_internal.wasm` 里能检索到的相关文案：
  - `New timestamp is equal or less than the last one.`
  - `This timestamp is ` … `". Current minimum expected timestamp is `（分段拼接）
  - `Invalid input timestamp in ProcessNode(). timestamp: `
  - 提示语 `…Are you using a custom InputStreamHandler? Note that some InputStreamHandlers allow timestamps that are not strictly monotonically increasing…`
- 即：**timestamp 必须严格递增，重复或倒退都会报错**。实际抛到 JS 的完整异常文本〔未能核实〕（未运行）。
- 官方文档对此的表述：`Synchronous across decoded frames with monotonic timestamps (never drops frames)`；示例代码用 `performance.now()`。
- 模式不匹配时的报错文案〔已核实，bundle〕：
  - 非 `VIDEO` 模式调用 `detectForVideo` → `Task is not initialized with video mode. 'runningMode' must be set to 'VIDEO'.`
  - `VIDEO` 模式调用 `detect` → `Task is not initialized with image mode. 'runningMode' must be set to 'IMAGE'.`

### 6.6 `HandLandmarker.HAND_CONNECTIONS`〔已核实〕

是**静态属性**，随类导出，不需要单独 import。共 21 条：

```
(0,1) (1,2) (2,3) (3,4) (0,5) (5,6) (6,7) (7,8) (5,9) (9,10) (10,11)
(11,12) (9,13) (13,14) (14,15) (15,16) (13,17) (0,17) (17,18) (18,19) (19,20)
```

bundle 中的值与官方仓库 `hand_landmarks_connections.ts` 一致〔已核实〕。画骨架：

```ts
new DrawingUtils(ctx2d).drawConnectors(landmarks, HandLandmarker.HAND_CONNECTIONS, { color: '#0af', lineWidth: 2 });
```

`DrawingUtils` 的构造函数有两个重载〔已核实，`vision.d.ts` 第 246、258 行〕：`(gpuContext: WebGL2RenderingContext)`，或 `(cpuContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, gpuContext?)`。`drawConnectors` / `drawLandmarks` **只能在用 2D 上下文初始化时使用**。

### 6.7 GPU / CPU delegate、`canvas`、`close()`〔已核实，bundle 文本〕

- **切换 delegate = 销毁后重建**。`setOptions` 里虽然能传 `baseOptions`，但官方没有给出运行中切换 delegate 的保证；稳妥做法是 `close()` 后用另一个 delegate 调一次 `createFromOptions`〔分析〕。
- **没有自动回退**：`"GPU"` 就用 GPU，否则一律 CPU。GPU 初始化失败需要应用层自己捕获并用 CPU 重建（仓库② 的写法：`create("GPU").catch(() => create("CPU"))`）。
- **`canvas` 不是必填**。类型注释写「GPU 处理必须设置」，但实现是：不传时自动创建一个 `OffscreenCanvas(1, 1)`；在不支持 `OffscreenCanvas`、或是 Safari 且版本低于 17 的环境里，改为创建一个普通 canvas 并在控制台 `warn`。
- **创建后不能换 canvas**：`setOptions` 传入不同的 canvas 会抛 `You must create a new task to reset the canvas.`。
- **不建议把 three 的画布传给它**〔分析〕：类型注释写的是「任务会初始化一个 WebGL 上下文，若失败则抛错（例如该画布已经初始化了另一种类型的上下文）」〔已核实〕；运行时取上下文的写法是 `canvas.getContext("webgl2") || canvas.getContext("webgl")`〔已核实〕。同一画布上同类型的 `getContext` 会返回同一个上下文对象，两个库会共用并互相改写 GL 状态；类型不同则直接抛错。让 MediaPipe 使用自动创建的离屏画布即可。
- **`close()`**：释放 GPU 资源 → 关闭原生计算图。另外会关闭指标上报器，**关闭时会触发一次最终上报**（见 6.12）。
- 相关报错文案〔已核实，bundle〕：`No OpenGL canvas configured.`；`Failed to obtain WebGL context from the provided canvas. \`getContext()\` should only be invoked with \`webgl\` or \`webgl2\`.`

### 6.8 handedness 的镜像语义（**已用真实照片裁决，见本节末尾**）

**读到的官方表述**〔已核实，三处措辞一致〕：

> `vision.d.ts`（1.3.0，第 1052～1064 行）、官方仓库 Python / Web 源码注释：
> 「Left and Right handedness correspond to the subject's hands, not the viewer. Passing a horizontally mirrored image will invert these outputs.」
>
> 官方文档（2026-12-03 更新）Task output 表：
> 「Handedness corresponds to the subject's hands, not the viewer; passing a horizontally mirrored image inverts these labels.」

即：**标签对应被摄者的手；传入水平镜像的图像会让标签反转**。按这个说法，把**原始（未镜像）**的摄像头帧直接送入模型，得到的标签就是用户真实的左右手，不需要交换。

**与流传说法的冲突**〔未能核实哪一方与运行时行为一致〕：

| 说法 | 出处 | 对「原始帧」的操作指引 |
|---|---|---|
| A：标签对应被摄者的手；镜像输入会反转 | 1.3.0 类型定义、官方仓库源码注释、现行官方文档 | **不交换** |
| B：模型假定输入是自拍镜像；若不是，请在应用里交换 | 旧版 Hands solutions 文档（本次未能打开原文） | **交换** |

- 两种说法给出的指引**相反**。
- 本项目契约 `src/gesture/types.ts` 中 `HandObservation.handedness` 的注释写的是说法 B（「其约定假定输入为自拍镜像画面」），`HandFrame.hand` 要求「`'Right'` 表示用户的右手」。
- 仓库② 的适配器按说法 B 实现（原始帧 → 交换标签），但其 README 自述从未用真实摄像头验证过。
- 官方测试的期望数据里，`pointing_up.jpg`、`thumb_up.jpg` 两张图的期望标签都是 `"Right"`、`score: 1.0`〔已核实〕；测试图片本体不在仓库树中〔未能核实〕，无法据此判断图片里的手与标签的对应关系。
- 官方文档的示例载荷把一只「左手」标为 `categoryName: "Left"`、`index: 1`〔已核实〕，同样无法反推输入是否镜像。

**建议的裁决方法**〔分析〕：实现前做一次真机冒烟测试——对着摄像头举起**右手**，手心朝镜头，打印原始的 `result.handedness[0][0].categoryName`：

- 输出 `"Right"` → 说法 A 成立，原始帧不需要交换；
- 输出 `"Left"` → 说法 B 成立，原始帧需要交换。

无论结果如何，把「是否交换」做成适配层里的一个常量开关。捏合、握拳、张开、双手距离缩放都与手性无关，**受影响的只有** `GestureOutput.hands` 的 `[左手, 右手]` 槽位和「按手性排序」的逻辑。

**另一个容易混淆的点**〔分析〕：预览窗口用 CSS `scaleX(-1)` 镜像显示视频时，送入模型的像素并没有变，所以关键点的 x 与用户在屏幕上看到的左右是反的，需要 `x → 1 - x`。这是**坐标翻转**，和上面的**标签交换**是两件独立的事，仓库② 恰好在同一个函数里做了这两件事。

**裁决结果（实现后的实测，2026-12-06）**〔已核实：真实手部照片 × 真实模型 1.3.0〕：

用 MediaPipe 官方测试集里的真实手部照片顶替摄像头帧，走与主应用相同的推理路径（`npm run e2e:footage`；原始关键点另由 `node scripts/mediapipe-hands.mjs` 输出）：

| 输入 | 原始（未镜像）图像的输出 | 水平镜像后的输出 |
|---|---|---|
| `right_hands.jpg`（两只右手，手背朝镜头） | `Right` ×2（0.96 / 0.94） | `Left` ×2 |
| `left_hands.jpg`（两只左手，手背朝镜头） | `Left` ×2（0.97 / 0.97） | `Right` ×2 |

→ **说法 A 成立**：未镜像的帧送入模型，标签就是被摄者真实的手，**不需要交换**；镜像输入会让标签翻转。本项目按此实现（`handednessConvention: 'subject'`），`types.ts` 的注释已同步更正。

- 证据：`docs/evidence/mediapipe-handedness.txt`（7 张照片 × 原图 / 镜像）、`docs/evidence/real-footage.json`（主应用管线里的左右手槽位与手势标签）。
- 局限：验证用的是静态照片，不是本机摄像头前的真人举手（当时没有人可出镜配合）。

### 6.9 wasm 文件清单〔已核实〕

`node_modules\@mediapipe\tasks-vision\wasm\`（1.3.0，共 4 个文件）：

| 文件 | 字节数 | 用途 |
|---|---|---|
| `vision_wasm_internal.js` | 336,957 | 加载器（默认模式） |
| `vision_wasm_internal.wasm` | 14,936,533 | 运行时（默认模式） |
| `vision_wasm_module_internal.js` | 336,995 | 加载器（`useModule = true`） |
| `vision_wasm_module_internal.wasm` | 14,936,553 | 运行时（`useModule = true`） |

合计 30,547,038 字节。

**与本项目 `public/` 的比对**〔已核实〕：`public\mediapipe\wasm\` 下正是这 4 个文件，与包内**逐字节相同**；`public\models\hand_landmarker.task` 的大小（7,819,105）与 MD5 都和官方对象一致。因此：

- `FilesetResolver.forVisionTasks('/mediapipe/wasm')` 即可（默认只用前两个文件）。
- 项目本地的 wasm 与模型是完整、未被改动的。

### 6.10 模型文件 `hand_landmarker.task`〔已核实，HEAD 与存储桶清单〕

| 项 | 值 |
|---|---|
| 固定版本地址 | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task` |
| 「最新版」地址 | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task`（与固定版本同为 7,819,105 字节） |
| 大小 | 7,819,105 字节 |
| MD5 | `15318430ea3851670fe9914116a9cfad`（来自响应头 `x-goog-hash` 与 `ETag`） |
| 响应头 | `Content-Type: application/octet-stream`；`Access-Control-Allow-Origin: *`；`Cache-Control: public, max-age=3600`；`Last-Modified: 2023-04-26` |
| 存储桶 | `hand_landmarker/` 前缀下**只有**上述两个对象；桶内没有 `LICENSE` / `README` 对象 |
| 模型规格（官方文档） | HandLandmarker (full)，输入 192×192 与 224×224，float 16；内含手掌检测与手部关键点两个模型 |

**许可证**〔未能核实〕：模型文件自身的许可条款本次没有读到——官方模型卡页面两次返回 500，存储桶里没有随附的许可证文件，MediaPipe 仓库树里也不包含这个模型。能确认的是：MediaPipe 源码仓库和 `@mediapipe/tasks-vision` npm 包都是 Apache-2.0，这**覆盖代码，不等于覆盖模型文件**。交付前应另行确认模型文件的许可条款。

本项目已把模型放在 `public\models\hand_landmarker.task`，运行时不再请求 Google 的存储桶。

### 6.11 1.3.0 相对 0.10.x 的差异〔已核实，逐版本对比类型定义与 bundle〕

对比了 0.10.3、0.10.14、0.10.21、0.10.35、1.0.0、1.1.0、1.2.0、1.3.0 八个版本：

| 项目 | 结论 |
|---|---|
| `HandLandmarker` 的公共成员 | **0.10.3 → 1.3.0 完全一致**（`HAND_CONNECTIONS`、三个工厂方法、`setOptions`、`detect`、`detectForVideo`）。仅 `createFromModelBuffer` 的参数从 `Uint8Array` 扩展为可接受 `ReadableStreamDefaultReader`（0.10.14 起） |
| `HandLandmarkerOptions` 字段 | **完全一致**（`numHands`、三个置信度） |
| `runningMode` | **始终只有** `"IMAGE" \| "VIDEO"` |
| `canvas` 选项 | 0.10.3 起就有，不是 1.x 新增 |
| `handedness` 字段 | 0.10.3 只有 `handednesses`；**0.10.14 起新增 `handedness`，并把 `handednesses` 标为弃用**，之后一直如此。网上教程里的 `handednesses[i][0].categoryName` 在 1.3.0 仍能运行，但应改用 `handedness` |
| `NormalizedLandmark` | 0.10.3 只有 x/y/z；0.10.14 起有 `visibility`；1.1.0 起增加可选的 `presence` |
| `DrawingUtils` 构造函数 | 0.10.3 只接受 2D 上下文；0.10.14 起是现在的两个重载 |
| `FilesetResolver.forVisionTasks(basePath, useModule?)` | `useModule` 参数 0.10.35 起才有 |
| **`FilesetResolver.isSimdSupported`** | 0.10.3～1.2.0 都有，**1.3.0 移除** |
| **SIMD 自动回退** | 0.10.3～1.2.0 的 `forVisionTasks` 内部会实例化一段几十字节的 wasm 来检测 SIMD，不支持时自动改用 `_nosimd` 变体（`useModule = true` 时直接视为支持、不做检测）。**1.3.0 删除了这段检测**：bundle 里 `WebAssembly.instantiate` 与 `WebAssembly.validate` 均为 0 次出现 |
| **wasm 文件** | 0.10.3～0.10.21：4 个（含 `nosimd`）；0.10.35～1.2.0：6 个（新增 `module` 变体）；**1.3.0：4 个（`nosimd` 被移除）** |
| 其它任务族的 `for*Tasks` | `forGenAiExperimentalTasks` 在 0.10.21 有、0.10.35 的类型定义里已无；1.1.0 新增 `forDecisionTasks`、`forRetrievalTasks`、`forLiteRtLmTextTasks`；1.3.0 移除 `forGenAiTasks`、`forLiteRtLmTextTasks`（与手部任务无关） |
| `TaskRunner.enableLogging()` | 1.0.0 起出现在类型定义里，但在 1.0.0～1.3.0 的 bundle 中都检索不到这个方法名。**不要调用** |
| **指标上报** | 0.10.3 / 0.10.14 / 0.10.21 / 0.10.35 的 bundle 里没有上报端点；**1.0.0 起出现**（见 6.12） |

**对网上 0.10.x 教程代码的直接影响**〔分析〕：

1. `result.handednesses` → 改为 `result.handedness`。
2. `FilesetResolver.isSimdSupported(...)` → 删除；1.3.0 调用会得到「不是函数」的错误。
3. 复制 wasm 的脚本如果包含 `vision_wasm_nosimd_internal.*` → 删除这两个文件名。
4. 其余 `createFromOptions` / `detectForVideo` 写法不需要改。

1.3.0 删除 `nosimd` 变体后，**不支持 WebAssembly SIMD 的环境是否还能运行**〔未能核实〕：加载器脚本（336,957 字节）里检索不到任何 `simd` 相关文本，也没有看到替代的检测逻辑。

### 6.12 指标上报（隐私相关）〔已核实，README / NOTICE / bundle 文本〕

包内 `README.md` 与 `NOTICE`（26,002 行）顶部的「MediaPipe Tasks Privacy Notice」（标注 2026-06-05 修改）原文要点：

- 输入数据（图像、视频、文本）在设备上处理，MediaPipe **不会**把输入数据发到 Google 服务器。
- MediaPipe Tasks API **会向 Google 发送**关于 API 性能与使用情况的指标。
- **应用方有责任**按照适用法律就 Google 处理这些指标取得用户的知情同意。

`vision_bundle.mjs` 中对应的实现：

| 项 | 值 |
|---|---|
| 端点 | `https://odml.pa.googleapis.com/v1/log`（bundle 里唯一的外部 URL） |
| 方法 / 格式 | `POST`，`Content-Type: application/x-protobuf` |
| 频率 | 每 60 秒批量发送一次；`close()` 时再发送一次 |
| 请求头 | `x-goog-api-key`（密钥以 base64 形式存放在 wasm 内，运行时解码） |
| 凭据 | `withCredentials: false`；超时 10 秒 |
| 失败处理 | 一次失败后清空队列并停止后续上报 |
| 上报内容 | 任务类型编号（`HandLandmarker` = 10）、运行模式，以及若干计数与计时字段〔已核实到字段存在，各字段的确切含义未逐一核实〕；不含图像数据 |
| 关闭开关 | 未发现（`telemetry`、`metrics`、`optOut` 等关键字均无命中） |

**对项目的要求**〔分析〕：在首次开启摄像头的说明里和交付文档中写明「手部检测运行时会向 Google 发送匿名性能指标；摄像头画面不会上传」。

### 6.13 最小可用代码（20 行）

```ts
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

// wasm 已本地化：public/mediapipe/wasm/ 下需有 vision_wasm_internal.{js,wasm}
const vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm');
const landmarker = await HandLandmarker.createFromOptions(vision, {
  baseOptions: { modelAssetPath: '/models/hand_landmarker.task', delegate: 'GPU' }, // 失败则改 'CPU' 重建
  runningMode: 'VIDEO',                       // 类型只有 "IMAGE" | "VIDEO"
  numHands: 2,
  minHandDetectionConfidence: 0.6,            // 默认 0.5
  minHandPresenceConfidence: 0.6,             // 默认 0.5，低于则重新触发手掌检测
  minTrackingConfidence: 0.5,                 // 默认 0.5，帧间包围框 IoU 阈值
});
let lastVideoTime = -1;
function onFrame(video: HTMLVideoElement, now: number) {
  if (video.readyState < 2 || video.currentTime === lastVideoTime) return; // 只在新视频帧推理
  lastVideoTime = video.currentTime;
  const result = landmarker.detectForVideo(video, now); // now 必须严格递增，如 performance.now()
  const hand = result.handedness[0]?.[0];               // 用 .handedness；handednesses 已弃用
  return { hand, lm: result.landmarks[0] };             // landmarks[i] 与 handedness[i] 对应同一只手
}
```

路径 `/mediapipe/wasm` 与 `/models/hand_landmarker.task` 对应本项目 `public/` 目录下已有的文件〔已核实〕。置信度数值取自仓库②，仅作起点。

### 6.14 官方文档核对〔已核实〕

`developers.google.com` 直连与 WebFetch 均超时，改用 `webReader` 成功读取（页面标注 `Last updated 2026-12-03 UTC`）。核对结果：

| 项目 | 官方文档 | 与 1.3.0 包内类型定义 |
|---|---|---|
| `FilesetResolver.forVisionTasks(...)` | 示例传 `"https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm"` | 一致 |
| `createFromOptions` 选项名 | `baseOptions: { modelAssetPath, delegate: "GPU" }`、`runningMode`、`numHands` | 一致 |
| 配置选项表（Web） | `runningMode`、`numHands`、`minHandDetectionConfidence`、`minHandPresenceConfidence`、`minTrackingConfidence`，默认值 `IMAGE / 1 / 0.5 / 0.5 / 0.5` | 一致 |
| 摄像头循环 | `runningMode: "VIDEO"` + `requestAnimationFrame`；`video.currentTime !== lastVideoTime` 去重；`detectForVideo(video, performance.now())` | 一致 |
| 示例读取的字段 | `result.landmarks, result.handedness` | 一致 |
| handedness 说明 | 「对应被摄者的手，不是观看者；传入水平镜像图像会反转这些标签」 | 一致 |
| 骨架绘制 | `DrawingUtils(ctx).drawConnectors(landmarks, HandLandmarker.HAND_CONNECTIONS)` | 一致 |

一处**文档内部不一致**：Task output 表里写 Web 端字段名是 `handednesses`，而同一页的代码示例用的是 `result.handedness`；类型定义里 `handednesses` 是弃用别名。以类型定义为准，用 `handedness`。

---

## 7. UnrealBloomPass 用法（three 0.187.0）

> 来源：`C:\Users\20748\Desktop\Christmas tree\node_modules\three\examples\jsm\postprocessing\`（`UnrealBloomPass.js` 541 行、`OutputPass.js`、`EffectComposer.js`、`TexturePass.js`、`RenderPass.js`、`Pass.js`），`examples\jsm\shaders\`（`OutputShader.js`、`LuminosityHighPassShader.js`、`CopyShader.js`），`src\renderers\webgl\WebGLPrograms.js`，以及 `https://threejs.org/docs/pages/UnrealBloomPass.html`。
> 导入路径：three 0.187.0 的 `package.json` `exports` 含 `"./addons/*": "./examples/jsm/*"`，所以 `three/addons/postprocessing/UnrealBloomPass.js` 可直接使用〔已核实〕。

### 7.1 构造函数〔已核实〕

```ts
new UnrealBloomPass(resolution?: Vector2, strength = 1, radius?: number, threshold?: number)
```

| 参数 | 含义 | 说明 |
|---|---|---|
| `resolution` | 效果分辨率 | 省略时为 `(256, 256)`。加入 composer 时会被 `setSize` 覆盖为 composer 的实际尺寸，所以构造时的值不关键 |
| `strength` | 泛光强度 | 默认 `1`；直接作为合成阶段的乘数 |
| `radius` | 泛光半径 | **必须在 `[0, 1]`**。越大，权重越偏向更模糊的低分辨率层 |
| `threshold` | 亮度阈值 | 限定哪些亮区参与泛光；作用在**线性 HDR 亮度**上 |

对应的可读写属性：`strength`、`radius`、`threshold`、`resolution`、`clearColor`（默认黑）。`needsSwap` 被固定为 `false`。

### 7.2 内部流程（参数为什么这样起作用）〔已核实〕

每次 `render` 依次执行：

1. **提取亮区**：用亮度高通着色器把画面过滤到一个**半分辨率**的 `HalfFloatType` 渲染目标。判定式是 `smoothstep(threshold, threshold + 0.01, 亮度)`，即阈值处有 0.01 宽的软过渡；亮度是三通道加权和，权重取自工作色彩空间的亮度系数〔已核实，`WebGLProgram.js`、`ColorManagement.js`〕。
2. **逐级模糊**：共 5 级，每级分辨率减半，各做一次水平 + 垂直的可分离高斯模糊；核大小依次为 6、10、14、18、22。
3. **合成**：5 级模糊结果按权重 `1.0、0.8、0.6、0.4、0.2` 相加；`radius` 的作用是在「原权重」与「`1.2 - 原权重`」之间插值（所以 `radius = 1` 时最模糊的一级反而权重最大）。整体再乘 `3.0 × strength`（源码注释：为兼容旧的基于 alpha 的强度写法）。
4. **叠加**：以**加法混合**、预乘 alpha 的方式把泛光叠回输入画面（写入读缓冲，不交换缓冲）。

所有中间渲染目标都是 `HalfFloatType`、不带深度缓冲，所以能保留大于 1 的 HDR 值。

### 7.3 与 OutputPass 配合：颜色空间与色调映射〔已核实〕

**为什么需要 `OutputPass`**——`WebGLPrograms.js` 第 179～189、217 行的判定：

- 渲染目标是**屏幕**（`currentRenderTarget === null`）时：材质着色器按 `renderer.toneMapping` 做色调映射，按 `renderer.outputColorSpace` 做输出转换。
- 渲染目标是**普通渲染目标**时：**不做色调映射**，输出颜色空间固定为工作色彩空间（默认 `LinearSRGBColorSpace`）。

因此在 composer 链路里，场景一直保持「线性 HDR」，色调映射和 sRGB 转换被推迟到链尾。`OutputPass` 负责这件事，并且：

- 从 `renderer` 读取 `toneMapping`、`outputColorSpace`、`toneMappingExposure`；
- 这些设置变化时自动重建着色器宏（支持 `Linear` / `Reinhard` / `Cineon` / `ACESFilmic` / `AgX` / `Neutral` / `Custom` 七种）；
- 官方说明：`OutputPass` 应放在**每条 pass 链的末尾**；需要 sRGB 输入的 pass（如 FXAA）**必须放在它之后**。

**注意事项**：

1. `UnrealBloomPass` 的文档明确写着「使用此 pass 时，必须在 renderer 设置中启用 tone mapping」〔已核实〕。本项目已定为 ACES（`docs/CONTRACTS.md`）。
2. `threshold` 是在线性亮度上比较的〔已核实〕。要被点亮的像素，其线性亮度需要明显超过阈值；`docs/CONTRACTS.md` 里「粒子核心取 1.5～3.0」的说法与此一致。
3. 〔分析〕自定义粒子着色器的片元输出应保持为**线性 HDR 值**，不要在着色器里自己做 sRGB 转换或色调映射，否则 `OutputPass` 会再处理一次，画面发灰发白。
4. 〔分析〕若做「关闭 Bloom」的开关，建议只设 `bloomPass.enabled = false`，仍然走 composer。直接改用 `renderer.render()` 时，内建材质会在屏幕阶段自动做色调映射与 sRGB 转换，而自定义 `ShaderMaterial` 只有写着 `#include <tonemapping_fragment>` 和 `#include <colorspace_fragment>` 才会做——两条路径的颜色会对不上。
5. 〔分析〕`UnrealBloomPass` 必须在 `OutputPass` **之前**。放在之后的话，阈值会比较已经色调映射过的亮度，泛光也会叠加在 sRGB 画面上，效果和参数含义都会变。
6. 〔分析〕`strength` 越大泛光越亮，最终仍会被 ACES 压回可显示范围，所以高强度主要表现为「光晕扩散」而不是「更白」。阈值越高，参与泛光的像素越少，建议先定阈值再调强度和半径。

### 7.4 `composer.addPass` 的典型顺序〔已核实，官方示例〕

```
RenderPass → UnrealBloomPass → OutputPass →（可选）需要 sRGB 输入的 pass，如 FXAA
```

官方示例（`webgl_postprocessing_unreal_bloom.html`）：

- `renderer.toneMapping = THREE.ACESFilmicToneMapping`
- 构造参数 `new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 1.5, 0.4, 0.85)`
- 面板默认值 `threshold: 0, strength: 1, radius: 0.5, exposure: 1`
- 面板范围 `threshold 0～1`、`strength 0～3`、`radius 0～1`（步长 0.01）、`exposure 0.1～2`（实际写入 `renderer.toneMappingExposure = value⁴`）

本项目的链路（`docs/CONTRACTS.md`）：线性 HDR 渲染 → 景深 / 暗角 → UnrealBloom（阈值 0.62）→ ACES → sRGB，与上述顺序一致。

### 7.5 尺寸与释放〔已核实〕

- `composer.addPass(pass)` 会立即用 composer 的有效尺寸调用 `pass.setSize(...)`，不需要手动设。
- 窗口变化时：`renderer.setSize(w, h)` 之后调用 `composer.setSize(w, h)`，它会调整两个内部缓冲并逐个调用每个 pass 的 `setSize`。
- 像素比变化时调用 `composer.setPixelRatio(pr)`。
- `composer` 默认创建 `HalfFloatType` 的读写缓冲；最后一个**启用的** pass 自动渲染到屏幕（`composer.renderToScreen` 默认 `true`）。
- 释放：`composer.dispose()` 只释放内部缓冲和拷贝 pass；**每个 pass 需要各自调用 `dispose()`**。`UnrealBloomPass.dispose()` 会释放全部 11 个渲染目标（10 个模糊层 + 1 个亮区层）、8 个材质（5 个模糊 + 合成 + 叠加 + 基础）和全屏三角形〔已核实〕。注意亮区提取用的那一个材质**不在**它的 `dispose()` 列表里〔已核实，源码〕。

### 7.6 `TexturePass` 的用法〔已核实〕

```ts
new TexturePass(map: Texture, opacity = 1)
```

- 作用：把一张纹理铺满整个屏幕。着色器就是 `opacity × 纹理颜色`。
- `needsSwap = false`，**渲染到读缓冲**（或作为最后一个 pass 时直接到屏幕），所以它是「盖在当前画面上」，后续 pass 读到的是叠加后的结果。
- 材质关闭深度测试与深度写入、开启预乘 alpha，使用默认的正常混合；`opacity < 1` 时才标记为透明。
- 文档示例里给纹理设置了 `texture.colorSpace = THREE.SRGBColorSpace`〔已核实〕。这样 GPU 采样时转成线性值，最后由 `OutputPass` 统一输出。
- 〔分析〕常见用法有三种：
  1. 作为链首铺一张背景图（在 `RenderPass` 之前，或在 `RenderPass` 设 `clear = false` 的前提下叠加）；
  2. 作为链尾的淡入淡出遮罩：放一张纯色纹理并让 `opacity` 从 1 变到 0，实现从黑场淡入；
  3. 把照片卡片之类的整屏纹理叠加到场景上。
- 〔分析〕`opacity = 1` 时它**完全覆盖**之前的颜色，不要误当作半透明叠加。

### 7.7 `RenderPass` / `EffectComposer` 要点〔已核实〕

- `new RenderPass(scene, camera, overrideMaterial = null, clearColor = null, clearAlpha = null)`；`clear` 默认 `true`，`needsSwap = false`（渲染到读缓冲）。
- `composer.render(deltaTime?)`：不传时内部自己计算时间差。
- `composer.insertPass(pass, index)` 可插入到指定位置；`composer.removePass(pass)` 可移除。

### 7.8 代码片段

```ts
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

renderer.toneMapping = THREE.ACESFilmicToneMapping; // 必须设置；OutputPass 从 renderer 读取
const composer = new EffectComposer(renderer);      // 内部缓冲为 HalfFloatType（线性 HDR）
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 1.2, 0.4, 0.62);
composer.addPass(bloom);
composer.addPass(new OutputPass());
// 每帧：composer.render()
// 窗口变化：renderer.setSize(w, h); composer.setSize(w, h);
```

数值除阈值 0.62（取自 `docs/CONTRACTS.md`）外均为示例〔分析〕。

---

## 8. 未能核实事项汇总

| 事项 | 原因 |
|---|---|
| 三个仓库的实际手感、帧率、识别率 | 只读调研，未运行 |
| 仓库② 端到端测试失败的具体原因 | 未获取 CI 日志 |
| 对同一 timestamp 调用 `detectForVideo` 时抛出的完整异常文本 | 需要运行；本次只核实到 wasm 内的文案片段 |
| handedness 在「原始未镜像自拍帧」上的实际方向 | ~~需真机验证~~ **已用真实照片裁决：未镜像帧的标签即被摄者真实的手，不需交换（见 6.8 的裁决结果）**；尚未用真人对着本机摄像头举手复核 |
| 旧版「假定输入是自拍镜像」说法的官方原文 | 旧版文档页未能打开 |
| `hand_landmarker.task` 模型文件自身的许可条款 | 模型卡页面两次返回 500；存储桶与仓库都没有随附许可证文件 |
| 1.3.0 在不支持 WebAssembly SIMD 的环境是否可运行 | `nosimd` 变体与检测逻辑已移除，未做运行验证 |
| `forNpmTasks` 等方法在 0.10.3 之前是否存在 | 只对比了 0.10.3 及之后的版本 |
| `float16/latest` 模型地址的响应头 | 存储桶清单确认对象存在且大小相同；单独 HEAD 请求超时 |
| 官方测试图片（`pointing_up.jpg` 等）的内容 | 图片不在仓库树中，下载返回 404 |

---

## 9. 参考资料

**调研的三个仓库**

- ppongtong/gesture-particle：`https://github.com/ppongtong/gesture-particle`（分支 `master`；许可证声明见其 README 末尾，仓库内无 LICENSE 文件）
- leonardo-carnevalli/hand-gesture-3d：`https://github.com/leonardo-carnevalli/hand-gesture-3d`（分支 `main`；MIT）
- dilip324/interactive-3d-hand-particles：`https://github.com/dilip324/interactive-3d-hand-particles`（分支 `main`；仓库内无 LICENSE 文件）

**MediaPipe**

- 官方文档（Hand Landmarker）：`https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker?tab=Web`
- 官方文档（旧版指南）：`https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker/index`
- npm：`https://registry.npmjs.org/@mediapipe/tasks-vision`
- 官方源码仓库：`https://github.com/google-ai-edge/mediapipe`（`google/mediapipe` 会重定向到这里）
  - `mediapipe/tasks/web/vision/hand_landmarker/hand_landmarker.ts`
  - `mediapipe/tasks/web/vision/hand_landmarker/hand_landmarker_result.d.ts`
  - `mediapipe/tasks/web/vision/hand_landmarker/hand_landmarks_connections.ts`
  - `mediapipe/tasks/cc/vision/hand_landmarker/proto/hand_landmarker_graph_options.proto`
- 模型文件：`https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`

**three.js**

- `https://threejs.org/docs/pages/UnrealBloomPass.html`
- `https://threejs.org/docs/pages/OutputPass.html`
- `https://threejs.org/docs/pages/EffectComposer.html`
- `https://threejs.org/docs/pages/TexturePass.html`
- 官方示例：`https://threejs.org/examples/webgl_postprocessing_unreal_bloom.html`

**项目内相关文件**（只读查看）

- `C:\Users\20748\Desktop\Christmas tree\docs\CONTRACTS.md`
- `C:\Users\20748\Desktop\Christmas tree\src\gesture\types.ts`
- `C:\Users\20748\Desktop\Christmas tree\node_modules\@mediapipe\tasks-vision\vision.d.ts`
- `C:\Users\20748\Desktop\Christmas tree\node_modules\@mediapipe\tasks-vision\wasm\`
- `C:\Users\20748\Desktop\Christmas tree\node_modules\three\examples\jsm\postprocessing\`
- `C:\Users\20748\Desktop\Christmas tree\node_modules\three\src\renderers\webgl\WebGLPrograms.js`

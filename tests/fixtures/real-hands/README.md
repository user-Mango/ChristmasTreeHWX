# 真实手部照片（测试夹具）

这 7 张是**真实拍摄的手部照片**，用于 `npm run e2e:footage`：把它们当作摄像头画面，
送进真实的 MediaPipe 模型与本项目的分类器，检查「姿态与左右手识别得对不对」。
它们不进入产品构建，只在测试里使用。

| 文件 | 照片内容 | 来源 |
| --- | --- | --- |
| `fist.jpg` | 握拳（只露出指尖） | MediaPipe 仓库测试数据 `mediapipe/tasks/testdata/vision/fist.jpg` |
| `pointing_up.jpg` | 食指向上指 | MediaPipe 手势识别示例图片 `mediapipe-tasks/gesture_recognizer/pointing_up.jpg` |
| `thumb_up.jpg` | 竖大拇指 | MediaPipe 仓库测试数据 `mediapipe/tasks/testdata/vision/thumb_up.jpg` |
| `victory.jpg` | 剪刀手 | MediaPipe 手势识别示例图片 `mediapipe-tasks/gesture_recognizer/victory.jpg` |
| `woman_hands.jpg` | 两只手抬起（一只五指张开，一只拇指折向食指） | MediaPipe 手部关键点示例图片 `mediapipe-tasks/hand_landmarker/woman_hands.jpg` |
| `right_hands.jpg` | 两只右手，五指张开，手背朝镜头 | MediaPipe 仓库测试数据 `mediapipe/tasks/testdata/vision/right_hands.jpg` |
| `left_hands.jpg` | 两只左手，五指张开，手背朝镜头 | MediaPipe 仓库测试数据 `mediapipe/tasks/testdata/vision/left_hands.jpg` |

下载地址：`https://storage.googleapis.com/mediapipe-assets/<文件名>`、
`https://storage.googleapis.com/mediapipe-tasks/gesture_recognizer/<文件名>` 与
`https://storage.googleapis.com/mediapipe-tasks/hand_landmarker/<文件名>`（2026-12-06 获取，文件未做任何修改）。

## 许可

图片随 [google-ai-edge/mediapipe](https://github.com/google-ai-edge/mediapipe) 仓库分发，仓库整体为
Apache License 2.0。仓库没有为这些照片单独标注许可证或作者信息——**个别照片的原始授权未能核实**。
如果要在本项目之外使用这些图片，请自行向发布方确认。

## 局限

都是静态照片，只能验证握拳、指向、张开这类「姿态」与左右手；捏合、挥手、双手缩放等动作需要连续画面，这里没有覆盖
（也没有找到可用的「捏合」照片）。最后两次结果见 `docs/evidence/real-footage.json` 与 `docs/evidence/mediapipe-handedness.txt`。

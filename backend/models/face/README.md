# Face unlock models

Loaded by `backend/src/face/engine.js` with onnxruntime-node (CPU). Override the folder with `FACE_MODEL_DIR`.

| File | What it does | Source | Licence | SHA-256 |
|---|---|---|---|---|
| `yunet.onnx` | Face detection + 5 landmarks (input 640×640 BGR) | [opencv/face_detection_yunet](https://huggingface.co/opencv/face_detection_yunet) `face_detection_yunet_2023mar.onnx` | MIT | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `sface.onnx` | 128-d identity embedding of a 112×112 aligned face (RGB 0–255) | [opencv/face_recognition_sface](https://huggingface.co/opencv/face_recognition_sface) `face_recognition_sface_2021dec.onnx` | Apache-2.0 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `minifasnet_v2.onnx` | Passive anti-spoofing on an 80×80 BGR crop (0–255); class 1 = live, 0 = print, 2 = replay | [garciafido/minifasnet-v2-anti-spoofing-onnx](https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx), ONNX export of [minivision-ai/Silent-Face-Anti-Spoofing](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing) `2.7_80x80_MiniFASNetV2` | Apache-2.0 | `d7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b` |

Licence notes, checked 2026-11-15:
- SFace weights are published under Apache-2.0 by OpenCV; two open issues on opencv_zoo (#313, #318) ask about the training data behind them. MiniFASNet's code is Apache-2.0; an open upstream issue (#146) asks for an explicit statement about the pretrained weights. Re-check both before relying on them commercially.
- InsightFace's ArcFace models were not used: their pretrained weights are for non-commercial research only.

Changing a model changes the embeddings: `store.js` `MODEL_VERSION` must change with it, and every user then has to set up Face unlock again.

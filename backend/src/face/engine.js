// Face engine: detection (YuNet), alignment + identity embedding (SFace) and
// passive anti-spoofing (MiniFASNet V2), all on the CPU via onnxruntime-node.
//
// Models live in backend/models/face (licences: YuNet MIT, SFace Apache-2.0,
// MiniFASNet Apache-2.0; see that folder's README.md). They load lazily on the
// first face request, so boot never waits for them and a missing model only
// disables Face unlock (password still works).
//
// Nothing here logs or returns pixels or embeddings; callers get geometry and
// numbers only.

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = process.env.FACE_MODEL_DIR || path.resolve(HERE, "../../models/face");

const DET_SIZE = 640; // YuNet input is fixed at 640x640
const MAX_SIDE = 640; // frames are scaled to fit before detection
const DET_SCORE = 0.7;
const NMS_IOU = 0.3;
const STRIDES = [8, 16, 32];

// OpenCV's FaceRecognizerSF reference landmarks for a 112x112 crop.
const SFACE_REF = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

let ort = null;
let sessions = null;
let loading = null;
let loadError = null;

export function modelFiles() {
  return {
    detector: path.join(MODEL_DIR, "yunet.onnx"),
    recognizer: path.join(MODEL_DIR, "sface.onnx"),
    antispoof: path.join(MODEL_DIR, "minifasnet_v2.onnx"),
  };
}

/** True when the three model files exist (cheap; doesn't load them). */
export function modelsPresent() {
  return Object.values(modelFiles()).every((f) => fs.existsSync(f));
}

async function load() {
  if (sessions) return sessions;
  if (loading) return loading;
  loading = (async () => {
    ort = (await import("onnxruntime-node")).default;
    const opts = { logSeverityLevel: 3, intraOpNumThreads: 2, interOpNumThreads: 1 };
    const f = modelFiles();
    const [detector, recognizer, antispoof] = await Promise.all([
      ort.InferenceSession.create(f.detector, opts),
      ort.InferenceSession.create(f.recognizer, opts),
      ort.InferenceSession.create(f.antispoof, opts),
    ]);
    sessions = { detector, recognizer, antispoof };
    return sessions;
  })();
  try {
    return await loading;
  } catch (e) {
    loadError = e;
    loading = null;
    throw e;
  }
}

/** Loads the models; resolves false (never throws) when they can't load. */
export async function engineReady() {
  if (sessions) return true;
  if (!modelsPresent()) return false;
  try {
    await load();
    return true;
  } catch {
    return false;
  }
}

export function engineLoadError() {
  return loadError ? String(loadError.message || loadError) : null;
}

/** Decodes a JPEG/PNG buffer to raw RGB, EXIF-rotated, long side <= 640. */
export async function decodeImage(buf) {
  const { data, info } = await sharp(buf, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Detects faces. Returns [{ x, y, w, h, score, landmarks: [[x,y] x5] }] in the
 * decoded image's pixels, best first. Landmarks follow YuNet's order: two
 * eyes, nose tip, two mouth corners.
 */
export async function detectFaces(img) {
  const { detector } = await load();
  const plane = DET_SIZE * DET_SIZE;
  const input = new Float32Array(3 * plane); // BGR, 0..255, zero padded
  const { data, width, height, channels } = img;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * channels;
      const d = y * DET_SIZE + x;
      input[d] = data[s + 2];
      input[plane + d] = data[s + 1];
      input[2 * plane + d] = data[s];
    }
  }
  const out = await detector.run({
    input: new ort.Tensor("float32", input, [1, 3, DET_SIZE, DET_SIZE]),
  });
  const faces = [];
  for (const stride of STRIDES) {
    const cls = out[`cls_${stride}`].data;
    const obj = out[`obj_${stride}`].data;
    const bbox = out[`bbox_${stride}`].data;
    const kps = out[`kps_${stride}`].data;
    const cols = DET_SIZE / stride;
    const rows = DET_SIZE / stride;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const clsScore = Math.min(1, Math.max(0, cls[i]));
        const objScore = Math.min(1, Math.max(0, obj[i]));
        const score = Math.sqrt(clsScore * objScore);
        if (score < DET_SCORE) continue;
        const cx = (c + bbox[i * 4]) * stride;
        const cy = (r + bbox[i * 4 + 1]) * stride;
        const w = Math.exp(bbox[i * 4 + 2]) * stride;
        const h = Math.exp(bbox[i * 4 + 3]) * stride;
        const landmarks = [];
        for (let n = 0; n < 5; n++) {
          landmarks.push([(kps[i * 10 + 2 * n] + c) * stride, (kps[i * 10 + 2 * n + 1] + r) * stride]);
        }
        faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, landmarks });
      }
    }
  }
  faces.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const f of faces) {
    if (kept.every((k) => iou(k, f) <= NMS_IOU)) kept.push(f);
  }
  // Faces whose box lies mostly in the zero padding can't exist; clip to the image.
  return kept.filter((f) => f.x < width && f.y < height && f.x + f.w > 0 && f.y + f.h > 0);
}

/**
 * Head pose from the 5 landmarks, per the shared contract:
 *   yaw > 0  → nose toward the image's right (user turned to their own left)
 *   pitch    → smaller is chin up, larger is chin down
 */
export function headPose(landmarks) {
  const eyes = [landmarks[0], landmarks[1]].sort((p, q) => p[0] - q[0]);
  const [A, B] = eyes;
  const N = landmarks[2];
  const Mo = [(landmarks[3][0] + landmarks[4][0]) / 2, (landmarks[3][1] + landmarks[4][1]) / 2];
  const d = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1;
  const Em = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
  const u = [(B[0] - A[0]) / d, (B[1] - A[1]) / d];
  let v = [-u[1], u[0]];
  if (v[1] < 0) v = [-v[0], -v[1]];
  const n = [N[0] - Em[0], N[1] - Em[1]];
  const m = [Mo[0] - Em[0], Mo[1] - Em[1]];
  const yaw = (n[0] * u[0] + n[1] * u[1]) / d;
  const mouthDepth = m[0] * v[0] + m[1] * v[1];
  const pitch = mouthDepth > 0 ? (n[0] * v[0] + n[1] * v[1]) / mouthDepth : NaN;
  return { yaw, pitch, eyeDistance: d };
}

// Least-squares similarity transform (rotation + uniform scale + shift)
// mapping src points onto dst points. Returns { a, b, tx, ty } for
// X = a*x - b*y + tx, Y = b*x + a*y + ty.
function similarity(src, dst) {
  const n = src.length;
  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1];
  }
  sx /= n; sy /= n; dx /= n; dy /= n;
  let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i][0] - sx, y = src[i][1] - sy;
    const X = dst[i][0] - dx, Y = dst[i][1] - dy;
    num1 += x * X + y * Y;
    num2 += x * Y - y * X;
    den += x * x + y * y;
  }
  const a = num1 / den;
  const b = num2 / den;
  return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}

function sampleBilinear(img, x, y, out, o) {
  const { data, width, height, channels } = img;
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) {
    out[o] = out[o + 1] = out[o + 2] = 0;
    return;
  }
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1), y1 = Math.min(y0 + 1, height - 1);
  const fx = x - x0, fy = y - y0;
  for (let ch = 0; ch < 3; ch++) {
    const p00 = data[(y0 * width + x0) * channels + ch];
    const p01 = data[(y0 * width + x1) * channels + ch];
    const p10 = data[(y1 * width + x0) * channels + ch];
    const p11 = data[(y1 * width + x1) * channels + ch];
    out[o + ch] = (p00 * (1 - fx) + p01 * fx) * (1 - fy) + (p10 * (1 - fx) + p11 * fx) * fy;
  }
}

/** 112x112 RGB crop aligned to SFace's reference landmarks (like OpenCV alignCrop). */
function alignFace(img, landmarks) {
  const { a, b, tx, ty } = similarity(landmarks, SFACE_REF);
  const s2 = a * a + b * b;
  const out = new Float32Array(112 * 112 * 3);
  for (let v = 0; v < 112; v++) {
    for (let u = 0; u < 112; u++) {
      const px = u - tx, py = v - ty;
      const x = (a * px + b * py) / s2;
      const y = (-b * px + a * py) / s2;
      sampleBilinear(img, x, y, out, (v * 112 + u) * 3);
    }
  }
  return out;
}

/** L2-normalised 128-d identity embedding for one detected face. */
export async function embedFace(img, face) {
  const { recognizer } = await load();
  const crop = alignFace(img, face.landmarks);
  const plane = 112 * 112;
  const input = new Float32Array(3 * plane); // RGB, 0..255 (OpenCV swapRB=true, scale 1)
  for (let i = 0; i < plane; i++) {
    input[i] = crop[i * 3];
    input[plane + i] = crop[i * 3 + 1];
    input[2 * plane + i] = crop[i * 3 + 2];
  }
  const out = await recognizer.run({ data: new ort.Tensor("float32", input, [1, 3, 112, 112]) });
  const vec = Float32Array.from(out.fc1.data);
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// MiniFASNet's crop: the face box scaled 2.7x around its centre, shifted back
// inside the image (upstream CropImage._get_new_box), resized to 80x80.
function spoofCrop(img, face, scale = 2.7) {
  const { width: W, height: H } = img;
  const s = Math.min((H - 1) / face.h, (W - 1) / face.w, scale);
  const nw = face.w * s, nh = face.h * s;
  const cx = face.x + face.w / 2, cy = face.y + face.h / 2;
  let l = cx - nw / 2, t = cy - nh / 2, r = cx + nw / 2, btm = cy + nh / 2;
  if (l < 0) { r -= l; l = 0; }
  if (t < 0) { btm -= t; t = 0; }
  if (r > W - 1) { l -= r - W + 1; r = W - 1; }
  if (btm > H - 1) { t -= btm - H + 1; btm = H - 1; }
  l = Math.max(0, Math.trunc(l)); t = Math.max(0, Math.trunc(t));
  r = Math.trunc(r); btm = Math.trunc(btm);
  const cw = r - l + 1, ch = btm - t + 1;
  const out = new Float32Array(80 * 80 * 3);
  for (let v = 0; v < 80; v++) {
    for (let u = 0; u < 80; u++) {
      // cv2.resize INTER_LINEAR pixel-centre mapping
      const x = l + Math.min(cw - 1, Math.max(0, (u + 0.5) * (cw / 80) - 0.5));
      const y = t + Math.min(ch - 1, Math.max(0, (v + 0.5) * (ch / 80) - 0.5));
      sampleBilinear(img, x, y, out, (v * 80 + u) * 3);
    }
  }
  return out;
}

/** Probability (0..1) that the face is a live person rather than a print or a screen. */
export async function liveScore(img, face) {
  const { antispoof } = await load();
  const crop = spoofCrop(img, face);
  const plane = 80 * 80;
  const input = new Float32Array(3 * plane); // BGR, 0..255 like upstream's to_tensor
  for (let i = 0; i < plane; i++) {
    input[i] = crop[i * 3 + 2];
    input[plane + i] = crop[i * 3 + 1];
    input[2 * plane + i] = crop[i * 3];
  }
  const out = await antispoof.run({ input: new ort.Tensor("float32", input, [1, 3, 80, 80]) });
  const logits = Array.from(out.output.data);
  const max = Math.max(...logits);
  const exps = logits.map((x) => Math.exp(x - max));
  const sum = exps.reduce((p, q) => p + q, 0);
  return exps[LIVE_CLASS] / sum;
}

// Upstream Silent-Face-Anti-Spoofing labels: 0 = print, 1 = real, 2 = replay.
const LIVE_CLASS = 1;

/** Everything verify/enroll need from one frame. */
export async function analyzeFrame(buf) {
  const img = await decodeImage(buf);
  const faces = await detectFaces(img);
  if (!faces.length) return { faces: 0 };
  // A second face counts only when it is a real competitor (not a tiny
  // background face or a poster far behind).
  const main = faces[0];
  const others = faces.slice(1).filter((f) => f.w >= main.w * 0.5);
  if (others.length) return { faces: 1 + others.length };
  const pose = headPose(main.landmarks);
  const [embedding, live] = await Promise.all([embedFace(img, main), liveScore(img, main)]);
  return { faces: 1, faceWidth: main.w, pose, embedding, live, width: img.width, height: img.height };
}

// Face unlock, browser side: camera, MediaPipe Face Landmarker (pose + blink
// guidance only; the server decides the match) and frame capture. No JSX.
//
// Everything is self-hosted under /face (no CDN at runtime):
//  - /face/wasm/vision_wasm_internal.{js,wasm}: copied from
//    node_modules/@mediapipe/tasks-vision by scripts/copy-face-wasm.js
//    (runs in `npm run dev` / `npm run build`).
//  - /face/face_landmarker.task: Face Landmarker float16 v1, from
//    storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/
//    SHA-256 64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff
import type { FaceLandmarker, NormalizedLandmark } from "@mediapipe/tasks-vision";
import type { FaceStep } from "./face";

const WASM_BASE = "/face/wasm";
const MODEL_URL = "/face/face_landmarker.task";

// ---------------------------------------------------------------------------
// Model

let landmarkerPromise: Promise<FaceLandmarker> | null = null;

/** Face mesh edges for the scanner overlay (lib/face-mesh.ts), set once the model module loads. */
export type MeshEdges = { tessellation: { start: number; end: number }[]; contours: { start: number; end: number }[] };
let meshEdges: MeshEdges | null = null;
export const getMeshEdges = (): MeshEdges | null => meshEdges;

/** Loads the landmarker once per page (GPU delegate, CPU if that fails). */
export function loadFaceLandmarker(): Promise<FaceLandmarker> {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      // Lazy on purpose: the 150 KB MediaPipe bundle only loads on the lock
      // screen / setup wizard, never in the main app chunks.
      const { FilesetResolver, FaceLandmarker } = await import("@mediapipe/tasks-vision");
      meshEdges = {
        tessellation: FaceLandmarker.FACE_LANDMARKS_TESSELATION,
        contours: FaceLandmarker.FACE_LANDMARKS_CONTOURS,
      };
      const fileset = await FilesetResolver.forVisionTasks(WASM_BASE);
      const create = (delegate: "GPU" | "CPU") =>
        FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate },
          runningMode: "VIDEO",
          numFaces: 2,
          outputFaceBlendshapes: true,
        });
      try {
        return await create("GPU");
      } catch (e) {
        console.warn("face: GPU delegate failed, using CPU", e);
        return await create("CPU");
      }
    })();
    // A failed load (offline, missing files) may be retried by the next caller.
    landmarkerPromise.catch(() => {
      landmarkerPromise = null;
    });
  }
  return landmarkerPromise;
}

// ---------------------------------------------------------------------------
// Camera

export type CameraErrorKind = "denied" | "none" | "busy" | "unsupported";

export class CameraError extends Error {
  constructor(public kind: CameraErrorKind, message: string) {
    super(message);
  }
}

export async function openCamera(): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new CameraError("unsupported", "This browser can't use the camera here.");
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
  } catch (e) {
    const name = e instanceof DOMException ? e.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new CameraError("denied", "Camera access is blocked.");
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") {
      throw new CameraError("none", "No camera found on this device.");
    }
    if (name === "NotReadableError" || name === "AbortError") {
      throw new CameraError("busy", "The camera is in use by another app.");
    }
    throw new CameraError("unsupported", "Couldn't start the camera.");
  }
}

export function stopCamera(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => t.stop());
}

// ---------------------------------------------------------------------------
// Readings

/** Long side of a captured frame, and the scale face sizes are judged at. */
export const CAPTURE_LONG_SIDE = 640;
/** Server needs a face box >= 90 px wide in the captured frame; keep margin. */
export const MIN_FACE_WIDTH = 110;

export type FaceReading = {
  /** Faces in view (0, 1 or 2+; numFaces is 2). */
  faces: number;
  /** Pose of the single face, per the shared contract; null unless faces === 1. */
  yaw: number | null;
  pitch: number | null;
  /** Face width in captured-frame pixels. */
  faceWidth: number;
  /** eyeBlinkLeft / eyeBlinkRight blendshape scores. */
  blinkLeft: number;
  blinkRight: number;
  /** Nose movement since the previous reading, in eye-distance units. */
  motion: number;
  /** The single face's 478 landmarks (normalised to the video frame), for the scanner overlay. */
  landmarks: NormalizedLandmark[] | null;
};

type Pt = { x: number; y: number };

const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;

/**
 * Pose geometry, shared with the server (raw, unmirrored frame, in pixels):
 *  A/B = eye centres on the image's left/right (midpoints of landmarks 33/133
 *  and 362/263, ordered by x), N = nose tip (1), Mo = mouth-corner midpoint
 *  (61/291). d = |B − A|, Em = (A + B)/2, u = (B − A)/d, v = (−u.y, u.x)
 *  pointing down the face.
 *  yaw = ((N − Em)·u)/d: positive = the user turned to their own left.
 *  pitch = ((N − Em)·v)/((Mo − Em)·v): smaller = chin up, larger = chin down.
 */
export function facePose(lm: NormalizedLandmark[], width: number, height: number) {
  const p = (i: number): Pt => ({ x: lm[i].x * width, y: lm[i].y * height });
  const e1 = mid(p(33), p(133));
  const e2 = mid(p(362), p(263));
  const [A, B] = e1.x <= e2.x ? [e1, e2] : [e2, e1];
  const N = p(1);
  const Mo = mid(p(61), p(291));
  const AB = sub(B, A);
  const d = Math.hypot(AB.x, AB.y);
  if (d < 1e-6) return null;
  const Em = mid(A, B);
  const u: Pt = { x: AB.x / d, y: AB.y / d };
  let v: Pt = { x: -u.y, y: u.x };
  if (v.y < 0) v = { x: -v.x, y: -v.y };
  const nE = sub(N, Em);
  const mouth = dot(sub(Mo, Em), v);
  if (Math.abs(mouth) < 1e-6) return null;
  return { yaw: dot(nE, u) / d, pitch: dot(nE, v) / mouth, nose: N, eyeDistance: d };
}

function blendshape(categories: { categoryName: string; score: number }[] | undefined, name: string) {
  return categories?.find((c) => c.categoryName === name)?.score ?? 0;
}

/** Runs the landmarker on the current video frame. One instance per capture run. */
export class FaceTracker {
  private lastTs = 0;
  private lastNose: Pt | null = null;

  constructor(private landmarker: FaceLandmarker) {}

  read(video: HTMLVideoElement): FaceReading | null {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h || video.readyState < 2) return null;
    // VIDEO mode needs strictly increasing timestamps.
    const ts = Math.max(performance.now(), this.lastTs + 1);
    this.lastTs = ts;
    const res = this.landmarker.detectForVideo(video, ts);
    const faces = res.faceLandmarks.length;
    if (faces !== 1) {
      this.lastNose = null;
      return { faces, yaw: null, pitch: null, faceWidth: 0, blinkLeft: 0, blinkRight: 0, motion: 0, landmarks: null };
    }
    const lm = res.faceLandmarks[0];
    const scale = Math.min(1, CAPTURE_LONG_SIDE / Math.max(w, h));
    let minX = Infinity;
    let maxX = -Infinity;
    for (const l of lm) {
      if (l.x < minX) minX = l.x;
      if (l.x > maxX) maxX = l.x;
    }
    const pose = facePose(lm, w, h);
    const cats = res.faceBlendshapes?.[0]?.categories;
    let motion = 0;
    if (pose) {
      if (this.lastNose) {
        const m = sub(pose.nose, this.lastNose);
        motion = Math.hypot(m.x, m.y) / pose.eyeDistance;
      }
      this.lastNose = pose.nose;
    }
    return {
      faces,
      yaw: pose?.yaw ?? null,
      pitch: pose?.pitch ?? null,
      faceWidth: (maxX - minX) * w * scale,
      blinkLeft: blendshape(cats, "eyeBlinkLeft"),
      blinkRight: blendshape(cats, "eyeBlinkRight"),
      motion,
      landmarks: lm,
    };
  }
}

// ---------------------------------------------------------------------------
// Step triggers (stricter than the server, so its check passes)

/** How long a pose must be held before its frame is taken. */
export const HOLD_MS = 300;
/** Nose movement per reading above which the face counts as moving. */
export const MOVING = 0.04;

const CENTER_YAW = 0.08;
const TURN_DELTA = 0.2;
const TILT_DELTA = 0.1;
const EYES_CLOSED = 0.5;
const EYES_OPEN = 0.2;

export type Baseline = { yaw: number; pitch: number };

/** Whether a reading shows the pose a step asks for (blink excluded). */
export function poseMatches(step: Exclude<FaceStep, "blink">, r: FaceReading, base: Baseline | null): boolean {
  if (r.yaw === null || r.pitch === null) return false;
  if (step === "center") return Math.abs(r.yaw) <= CENTER_YAW;
  if (!base) return false;
  switch (step) {
    case "left":
      return r.yaw - base.yaw >= TURN_DELTA;
    case "right":
      return r.yaw - base.yaw <= -TURN_DELTA;
    case "up":
      return r.pitch - base.pitch <= -TILT_DELTA;
    case "down":
      return r.pitch - base.pitch >= TILT_DELTA;
  }
}

export const eyesClosed = (r: FaceReading) => r.blinkLeft > EYES_CLOSED && r.blinkRight > EYES_CLOSED;
export const eyesOpen = (r: FaceReading) => r.blinkLeft < EYES_OPEN && r.blinkRight < EYES_OPEN;
export const frontal = (r: FaceReading) => r.yaw !== null && Math.abs(r.yaw) <= CENTER_YAW;

// ---------------------------------------------------------------------------
// Frames

const MAX_FRAME_BYTES = 200 * 1024;

function decodedBytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length * 3) / 4 - pad;
}

/**
 * JPEG of the raw (unmirrored) current video frame, long side <= 640 px,
 * quality 0.85, lowered until it fits 200 KB decoded.
 */
export function captureFrame(video: HTMLVideoElement, canvas?: HTMLCanvasElement): string {
  const w = video.videoWidth;
  const h = video.videoHeight;
  const scale = Math.min(1, CAPTURE_LONG_SIDE / Math.max(w, h));
  const c = canvas ?? document.createElement("canvas");
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(video, 0, 0, c.width, c.height);
  let quality = 0.85;
  let url = c.toDataURL("image/jpeg", quality);
  while (decodedBytes(url) > MAX_FRAME_BYTES && quality > 0.45) {
    quality -= 0.1;
    url = c.toDataURL("image/jpeg", quality);
  }
  return url;
}

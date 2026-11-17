"use client";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, RotateCcw } from "lucide-react";
import { FaceCamera, type ScanStatus } from "@/components/face/FaceCamera";
import { Skeleton } from "@/components/ui/Skeleton";
import {
  createFaceChallenge,
  faceErrorCode,
  faceErrorStatus,
  faceErrorText,
  sendFaceFrame,
  type FacePurpose,
  type FaceStep,
} from "@/lib/face";
import {
  CameraError,
  FaceTracker,
  HOLD_MS,
  MIN_FACE_WIDTH,
  MOVING,
  captureFrame,
  eyesClosed,
  eyesOpen,
  frontal,
  loadFaceLandmarker,
  openCamera,
  poseMatches,
  stopCamera,
  type Baseline,
  type CameraErrorKind,
  type FaceReading,
  getMeshEdges,
} from "@/lib/face-capture";
import { drawFaceMesh, meshColors, type MeshColors } from "@/lib/face-mesh";

export const STEP_TEXT: Record<FaceStep, string> = {
  center: "Look straight at the camera",
  left: "Turn your head to your left",
  right: "Turn to your right",
  up: "Look up",
  down: "Look down",
  blink: "Blink",
};

const CAMERA_TEXT: Record<CameraErrorKind, string> = {
  denied: "Camera access is blocked. Allow the camera for this site to use Face unlock.",
  none: "No camera found on this device.",
  busy: "The camera is in use by another app. Close it and try again.",
  unsupported: "This browser can't use the camera here.",
};

// 422 codes that end this challenge: try again with a fresh one.
const RETRY_CODES = new Set(["face_mismatch", "bad_frames"]);
// A frame the server refused for this step only: retake just that step, never
// the ones already accepted.
const RETAKE_HINTS: Record<string, string> = {
  no_face: "We couldn't see your face. Hold it in the circle",
  multiple_faces: "Only you should be in view",
  face_too_small: "Move closer",
  not_live: "Use your real face in good light",
  inconsistent_faces: "Stay alone in view",
  bad_frames: "Let's take that one again",
};
// A dropped connection or a server restart while checking a frame: retry that
// frame quietly a few times before giving up.
const MAX_NETWORK_RETRIES = 3;
// The face path is closed for now: password only.
const FALLBACK_CODES = new Set(["face_attempts_exceeded", "face_unavailable", "face_disabled", "not_enrolled"]);

// Server lifetime is 2 minutes; renew a little earlier on our own clock.
const CHALLENGE_MS = 110_000;

type Phase =
  | { kind: "starting" }
  | { kind: "running" }
  | { kind: "checking" }
  | { kind: "submitting" }
  | { kind: "error"; message: string }
  | { kind: "done" };

type Challenge = { challengeId: string; steps: FaceStep[]; deadline: number };

export type FaceCaptureProps = {
  purpose: FacePurpose;
  /** Finishes the challenge once every step was accepted (verify or enroll). Throws the ApiError on failure. */
  submit: (challengeId: string) => Promise<void>;
  onSuccess: () => void;
  /**
   * The face path is unavailable (no/denied camera, model didn't load, server
   * says face_unavailable, too many tries). Given → the parent switches to
   * the password; absent → the runner shows the message with "Try again".
   */
  onFallback?: (message: string) => void;
  /** Errors that aren't about the face (e.g. bad_password). Return true if handled. */
  onOtherError?: (e: unknown) => boolean;
};

/**
 * Guided face capture: opens the front camera, loads MediaPipe, asks the
 * server for a challenge and walks its steps. Each step's frame (from the raw
 * video) goes to the server as soon as it is taken and is checked there; an
 * accepted step is never asked again, a refused one is retaken alone. When
 * every step is accepted, `submit` finishes. Matching is the server's job.
 */
export function FaceCapture(props: FaceCaptureProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const meshRef = useRef<HTMLCanvasElement>(null);
  const meshColorsRef = useRef<MeshColors | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  const [phase, setPhase] = useState<Phase>({ kind: "starting" });
  const [steps, setSteps] = useState<FaceStep[]>([]);
  const [stepIndex, setStepIndex] = useState(0);
  const [hint, setHint] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  const r = useRef({
    alive: true,
    // Bumped on mount and unmount (StrictMode mounts twice) and per challenge
    // request, so a stale async continuation can tell it lost the race.
    mount: 0,
    chReq: 0,
    run: 0,
    raf: 0,
    stream: null as MediaStream | null,
    tracker: null as FaceTracker | null,
    challenge: null as Challenge | null,
    // A short "why" after the server refused a frame, shown while the step is retaken.
    retakeHint: null as string | null,
    retakeUntil: 0,
    netRetries: 0,
    idx: 0,
    baseline: null as Baseline | null,
    holdStart: null as number | null,
    blink: "wait" as "wait" | "closed" | "opened",
    lastVideoTime: -1,
    hint: null as string | null,
    progress: 0,
    renewals: 0,
  });

  function stopLoop() {
    const s = r.current;
    s.run++;
    cancelAnimationFrame(s.raf);
  }

  function showHint(h: string | null) {
    if (r.current.hint === h) return;
    r.current.hint = h;
    setHint(h);
  }

  function showProgress(p: number) {
    const q = Math.round(p * 50) / 50;
    if (r.current.progress === q) return;
    r.current.progress = q;
    setProgress(q);
  }

  function fail(message: string, fallback: boolean) {
    stopLoop();
    const cb = propsRef.current.onFallback;
    if (fallback && cb) {
      cb(message);
      return;
    }
    setPhase({ kind: "error", message });
  }

  async function setup() {
    const s = r.current;
    const mount = s.mount;
    setPhase({ kind: "starting" });
    const [cam, model] = await Promise.allSettled([
      s.stream ? Promise.resolve(s.stream) : openCamera(),
      loadFaceLandmarker(),
    ]);
    if (mount !== s.mount) {
      if (cam.status === "fulfilled" && cam.value !== s.stream) stopCamera(cam.value);
      return;
    }
    if (cam.status === "rejected") {
      const e = cam.reason;
      fail(e instanceof CameraError ? CAMERA_TEXT[e.kind] : "Couldn't start the camera.", true);
      return;
    }
    s.stream = cam.value;
    if (model.status === "rejected") {
      console.warn("face: model failed to load", model.reason);
      fail("Face check couldn't start on this device.", true);
      return;
    }
    s.tracker = new FaceTracker(model.value);
    const video = videoRef.current;
    if (video && video.srcObject !== s.stream) {
      video.srcObject = s.stream;
      await video.play().catch(() => {});
    }
    await newChallenge();
  }

  async function newChallenge() {
    const s = r.current;
    const mount = s.mount;
    const req = ++s.chReq;
    stopLoop();
    setPhase({ kind: "starting" });
    showHint(null);
    showProgress(0);
    let ch;
    try {
      ch = await createFaceChallenge(propsRef.current.purpose);
    } catch (e) {
      if (mount === s.mount && req === s.chReq) handleError(e);
      return;
    }
    if (mount !== s.mount || req !== s.chReq) return;
    const serverLeft = ch.expiresAt - Date.now();
    s.challenge = {
      challengeId: ch.challengeId,
      steps: ch.steps,
      // Renew a little before the server's own expiry (enrollment gets longer).
      deadline: Date.now() + Math.max(10_000, serverLeft - 5_000),
    };
    s.idx = 0;
    s.baseline = null;
    s.holdStart = null;
    s.blink = "wait";
    s.retakeHint = null;
    s.netRetries = 0;
    setSteps(ch.steps);
    setStepIndex(0);
    startLoop();
  }

  /** (Re)starts the detection loop on the current step. */
  function startLoop() {
    const s = r.current;
    stopLoop();
    setPhase({ kind: "running" });
    const run = s.run;
    const tick = () => {
      if (run !== s.run || !s.alive) return;
      if (s.challenge && Date.now() > s.challenge.deadline) {
        newChallenge();
        return;
      }
      const video = videoRef.current;
      if (video && s.tracker && video.currentTime !== s.lastVideoTime) {
        s.lastVideoTime = video.currentTime;
        try {
          const reading = s.tracker.read(video);
          if (reading) {
            const mesh = meshRef.current;
            if (mesh) {
              meshColorsRef.current ??= meshColors(mesh);
              drawFaceMesh(mesh, video, reading.faces === 1 ? reading.landmarks : null, getMeshEdges(), meshColorsRef.current);
            }
            evaluate(reading, video);
          }
        } catch (e) {
          console.warn("face: detection failed", e);
          fail("Face check couldn't start on this device.", true);
          return;
        }
      }
      if (run === s.run) s.raf = requestAnimationFrame(tick);
    };
    s.raf = requestAnimationFrame(tick);
  }

  /** The hint to show when nothing else needs saying (a recent retake reason, if any). */
  function idleHint(): string | null {
    const s = r.current;
    return s.retakeHint && Date.now() < s.retakeUntil ? s.retakeHint : null;
  }

  function evaluate(reading: FaceReading, video: HTMLVideoElement) {
    const s = r.current;
    const ch = s.challenge;
    if (!ch) return;
    const step = ch.steps[s.idx];
    const total = ch.steps.length;
    const at = (frac: number) => showProgress((s.idx + frac) / total);

    let quality: string | null = null;
    if (reading.faces === 0) quality = "No face in view";
    else if (reading.faces > 1) quality = "Only you should be in view";
    else if (reading.faceWidth < MIN_FACE_WIDTH) quality = "Move closer";
    if (quality) {
      s.holdStart = null;
      showHint(quality);
      at(0);
      return;
    }
    const moving = reading.motion > MOVING;

    // Turns and tilts are measured from the user's own straight-ahead pose,
    // normally the centre frame (always the first step).
    if (!s.baseline && step !== "center" && frontal(reading) && !moving && reading.yaw !== null && reading.pitch !== null) {
      s.baseline = { yaw: reading.yaw, pitch: reading.pitch };
    }

    if (step === "blink") {
      if (s.blink === "wait" && eyesClosed(reading)) s.blink = "closed";
      else if (s.blink === "closed" && eyesOpen(reading)) s.blink = "opened";
      if (s.blink === "opened") {
        at(0.8);
        if (eyesOpen(reading) && frontal(reading) && !moving) {
          capture(step, reading, video);
          return;
        }
        showHint(moving ? "Hold still" : "Look straight at the camera");
        return;
      }
      at(s.blink === "closed" ? 0.5 : 0);
      showHint(idleHint());
      return;
    }

    if (!poseMatches(step, reading, s.baseline)) {
      s.holdStart = null;
      at(0);
      showHint(idleHint());
      return;
    }
    // A straight look must be steady the whole time; a turn only at the end.
    if (step === "center" && moving) {
      s.holdStart = null;
      at(0);
      showHint("Hold still");
      return;
    }
    const now = performance.now();
    if (s.holdStart === null) s.holdStart = now;
    const frac = Math.min(1, (now - s.holdStart) / HOLD_MS);
    at(frac * 0.9);
    if (frac < 1) {
      showHint("Hold it there");
      return;
    }
    if (moving) {
      showHint("Hold still");
      return;
    }
    capture(step, reading, video);
  }

  function capture(step: FaceStep, reading: FaceReading, video: HTMLVideoElement) {
    const s = r.current;
    const ch = s.challenge;
    if (!ch) return;
    if (!canvasRef.current) canvasRef.current = document.createElement("canvas");
    let image: string;
    try {
      image = captureFrame(video, canvasRef.current);
    } catch (e) {
      console.warn("face: capture failed", e);
      fail("Couldn't take a picture from the camera.", true);
      return;
    }
    // Pause detection while the server checks this one frame.
    stopLoop();
    setPhase({ kind: "checking" });
    const reached = reading.yaw !== null && reading.pitch !== null ? { yaw: reading.yaw, pitch: reading.pitch } : null;
    void checkFrame(ch, step, image, reached);
  }

  async function checkFrame(ch: Challenge, step: FaceStep, image: string, reached: Baseline | null) {
    const s = r.current;
    const mount = s.mount;
    const req = s.chReq;
    let done: boolean;
    try {
      ({ done } = await sendFaceFrame(ch.challengeId, { step, image }));
    } catch (e) {
      if (mount !== s.mount || req !== s.chReq) return;
      retakeOrFail(step, e);
      return;
    }
    if (mount !== s.mount || req !== s.chReq) return;
    // Accepted: this step is done for good.
    s.netRetries = 0;
    s.retakeHint = null;
    if (step === "center" && reached) s.baseline = reached;
    s.holdStart = null;
    s.blink = "wait";
    s.idx += 1;
    showHint(null);
    showProgress(s.idx / ch.steps.length);
    if (!done && s.idx < ch.steps.length) {
      setStepIndex(s.idx);
      startLoop();
      return;
    }
    void finish(ch);
  }

  /** The server refused a frame: retake only this step when that can help. */
  function retakeOrFail(step: FaceStep, e: unknown) {
    const s = r.current;
    const code = faceErrorCode(e);
    const status = faceErrorStatus(e);
    const body = typeof e === "object" && e !== null && "body" in e ? e.body : null;
    const left = typeof body === "object" && body !== null && "attemptsLeft" in body ? body.attemptsLeft : null;
    if (typeof left === "number" && propsRef.current.purpose === "verify") setAttemptsLeft(left);
    const hint =
      code === "pose_mismatch"
        ? step === "left" || step === "right"
          ? "Turn a little further and hold"
          : step === "center" || step === "blink"
            ? "Look straight at the camera"
            : "Try that once more"
        : code
          ? RETAKE_HINTS[code]
          : undefined;
    // Network trouble (no JSON answer, dropped connection, restart): same frame step again.
    const transient = !code || code === "network_error" || code === "non_json_response" || (status !== null && status >= 500 && status !== 503);
    if (hint && !(typeof left === "number" && left <= 0)) {
      s.retakeHint = hint;
    } else if (transient && s.netRetries < MAX_NETWORK_RETRIES) {
      s.netRetries += 1;
      s.retakeHint = "Connection hiccup. Hold on…";
    } else {
      handleError(e);
      return;
    }
    s.retakeUntil = Date.now() + 3000;
    s.holdStart = null;
    s.blink = "wait";
    showHint(s.retakeHint);
    startLoop();
  }

  async function finish(ch: Challenge) {
    const s = r.current;
    const mount = s.mount;
    setPhase({ kind: "submitting" });
    try {
      await propsRef.current.submit(ch.challengeId);
    } catch (e) {
      if (mount === s.mount) handleError(e);
      return;
    }
    if (mount !== s.mount) return;
    s.renewals = 0;
    setPhase({ kind: "done" });
    propsRef.current.onSuccess();
  }

  function handleError(e: unknown) {
    const s = r.current;
    const code = faceErrorCode(e);
    if (code === "challenge_expired" && s.renewals < 3) {
      s.renewals += 1;
      void newChallenge();
      return;
    }
    if (code && FALLBACK_CODES.has(code)) {
      fail(faceErrorText(e), true);
      return;
    }
    // Refused for a security reason with no tries left, or the challenge ended.
    if (code && (RETRY_CODES.has(code) || code === "not_live" || code === "inconsistent_faces")) {
      const body = typeof e === "object" && e !== null && "body" in e ? e.body : null;
      const left = typeof body === "object" && body !== null && "attemptsLeft" in body ? body.attemptsLeft : null;
      if (typeof left === "number") {
        setAttemptsLeft(left);
        if (left <= 0) {
          fail(`${faceErrorText(e)} Use your password instead.`, true);
          return;
        }
      }
      fail(faceErrorText(e), false);
      return;
    }
    if (propsRef.current.onOtherError?.(e)) {
      stopLoop();
      return;
    }
    fail(faceErrorText(e), false);
  }

  function retry() {
    const s = r.current;
    s.renewals = 0;
    if (s.stream && s.tracker) void newChallenge();
    else void setup();
  }

  useEffect(() => {
    const s = r.current;
    s.alive = true;
    s.mount += 1;
    void setup();
    return () => {
      s.alive = false;
      s.mount += 1;
      stopLoop();
      stopCamera(s.stream);
      s.stream = null;
      const video = videoRef.current;
      if (video) video.srcObject = null;
    };
    // Runs once per mount; everything it touches lives in refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const step = steps[stepIndex];
  const loading = phase.kind === "starting";
  const scanStatus: ScanStatus =
    phase.kind === "starting" ? "loading"
    : phase.kind === "running" ? "scanning"
    : phase.kind === "checking" || phase.kind === "submitting" ? "checking"
    : phase.kind === "done" ? "done"
    : "error";

  return (
    <div className="flex flex-col items-center gap-4">
      <FaceCamera videoRef={videoRef} meshRef={meshRef} progress={progress} status={scanStatus} />

      <div className="min-h-[56px] w-full text-center" aria-live="polite">
        {loading && (
          <div className="flex flex-col items-center gap-2">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3 w-32" />
          </div>
        )}
        {(phase.kind === "running" || phase.kind === "checking") && step && (
          <>
            <p className="text-base font-semibold text-text-primary">{STEP_TEXT[step]}</p>
            <p className="mt-1 text-sm text-text-tertiary">
              {phase.kind === "checking" ? "Checking…" : (hint ?? `Step ${stepIndex + 1} of ${steps.length}`)}
            </p>
          </>
        )}
        {phase.kind === "submitting" && (
          <>
            <p className="text-base font-semibold text-text-primary">Checking…</p>
            <p className="mt-1 text-sm text-text-tertiary">This takes a second.</p>
          </>
        )}
        {phase.kind === "done" && (
          <p className="inline-flex items-center gap-2 text-base font-semibold text-status-online">
            <CheckCircle2 size={18} /> Done
          </p>
        )}
        {phase.kind === "error" && (
          <div className="flex flex-col items-center gap-3">
            <p className="text-sm text-text-secondary">{phase.message}</p>
            {attemptsLeft !== null && attemptsLeft > 0 && props.purpose === "verify" && (
              <p className="text-xs text-text-tertiary">
                {attemptsLeft === 1 ? "1 try left" : `${attemptsLeft} tries left`}
              </p>
            )}
            <button
              type="button"
              onClick={retry}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border-subtle px-3 text-sm font-medium text-text-primary hover:bg-bg-elevated transition-colors"
            >
              <RotateCcw size={14} /> Try again
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

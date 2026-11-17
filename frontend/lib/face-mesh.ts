// Face unlock scanner overlay: draws the live face mesh (MediaPipe's 478
// landmarks) over the camera preview, like a biometric scanner. Display only;
// nothing here is sent anywhere. No JSX.
//
// The canvas sits exactly over the <video> (both `object-cover`, both
// mirrored with CSS), so landmarks are mapped with the same cover crop the
// video uses and drawn in raw, unmirrored coordinates.
import type { NormalizedLandmark } from "@mediapipe/tasks-vision";
import type { MeshEdges } from "./face-capture";

// Landmarks drawn as bright nodes: eyes, brows, nose, mouth, jaw and forehead.
const KEY_POINTS = [
  1, 4, 6, 10, 33, 61, 70, 105, 133, 152, 168, 172, 234, 263, 291, 300, 334, 362, 397, 454, 468, 473,
];

export type MeshColors = { line: string; soft: string; faint: string };

/** Reads the scanner colours from the CSS tokens (--face-scan*). */
export function meshColors(el: Element): MeshColors {
  const s = getComputedStyle(el);
  const v = (name: string) => s.getPropertyValue(name).trim();
  return { line: v("--face-scan"), soft: v("--face-scan-soft"), faint: v("--face-scan-faint") };
}

/** Clears the overlay, then draws the mesh of one face (if any). */
export function drawFaceMesh(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  landmarks: NormalizedLandmark[] | null,
  edges: MeshEdges | null,
  colors: MeshColors,
) {
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!landmarks || !vw || !vh) return;

  // Same mapping as `object-fit: cover`.
  const s = Math.max(cw / vw, ch / vh);
  const ox = (cw - vw * s) / 2;
  const oy = (ch - vh * s) / 2;
  const x = (i: number) => ox + landmarks[i].x * vw * s;
  const y = (i: number) => oy + landmarks[i].y * vh * s;

  const stroke = (list: { start: number; end: number }[], color: string, width: number) => {
    ctx.beginPath();
    for (const c of list) {
      if (!landmarks[c.start] || !landmarks[c.end]) continue;
      ctx.moveTo(x(c.start), y(c.start));
      ctx.lineTo(x(c.end), y(c.end));
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };

  if (edges) {
    stroke(edges.tessellation, colors.faint, 0.6);
    stroke(edges.contours, colors.soft, 1.1);
  }

  // A light dusting of mesh vertices.
  ctx.fillStyle = colors.soft;
  for (let i = 0; i < landmarks.length; i += 7) {
    ctx.beginPath();
    ctx.arc(x(i), y(i), 0.9, 0, Math.PI * 2);
    ctx.fill();
  }

  // Glowing key nodes.
  ctx.save();
  ctx.shadowColor = colors.line;
  ctx.shadowBlur = 8;
  ctx.fillStyle = colors.line;
  for (const i of KEY_POINTS) {
    if (!landmarks[i]) continue;
    ctx.beginPath();
    ctx.arc(x(i), y(i), i === 468 || i === 473 ? 2.6 : 1.8, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

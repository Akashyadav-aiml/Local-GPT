// Face unlock: copies MediaPipe's WebAssembly runtime from node_modules into
// public/face/wasm/, which lib/face-capture.ts loads with
// FilesetResolver.forVisionTasks("/face/wasm"). Self-hosted, never a CDN.
//
// Runs as the first half of `npm run dev` and `npm run build` (package.json),
// so scripts/deploy.sh (`npm --prefix frontend run build`) always ships the
// files of the installed @mediapipe/tasks-vision version. `next start` only
// serves public/ files that existed at build time, which this guarantees.
// public/face/wasm/ is git-ignored (2 files, ~15 MB). Only the non-module
// loader is copied: forVisionTasks(basePath) without `useModule` asks for
// vision_wasm_internal.{js,wasm} and nothing else.
const fs = require("fs");
const path = require("path");

const FILES = ["vision_wasm_internal.js", "vision_wasm_internal.wasm"];
const dest = path.join(__dirname, "..", "public", "face", "wasm");

fs.mkdirSync(dest, { recursive: true });
for (const name of FILES) {
  // The package exports each runtime file by name (its package.json is not).
  const from = require.resolve(`@mediapipe/tasks-vision/${name}`);
  const to = path.join(dest, name);
  const a = fs.statSync(from);
  const b = fs.existsSync(to) ? fs.statSync(to) : null;
  if (b && b.size === a.size && b.mtimeMs >= a.mtimeMs) continue;
  fs.copyFileSync(from, to);
}

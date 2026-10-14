// PM2 process file — production supervisor for backend + frontend + the
// meeting scheduler.
//
// Deploy:
//   npm --prefix frontend ci
//   npm --prefix frontend run build
//   pm2 start ecosystem.config.cjs       # first launch
//   pm2 save                              # snapshot for boot
//   pm2 startup                           # follow the printed sudo command
//   pm2 install pm2-logrotate             # see docs/deploy.md for config
//
// Hot-reload after code/config change:
//   pm2 reload ecosystem.config.cjs
//
// One-off ops:
//   pm2 logs whatsapp-backend
//   pm2 describe whatsapp-backend
//   pm2 monit
//
// Design notes:
//   * Fork mode, instances=1, for both apps. The backend keeps Baileys
//     pairing state on disk under AUTH_DIR — multiple writers would corrupt
//     it. Scale by adding paired sessions, not replicas. The frontend can
//     in principle scale to instances=max in cluster mode if needed; today
//     a single Node 20 worker handles the load fine.
//   * NODE_ENV=production for both. Backend's cookie SameSite=None;Secure
//     fires in prod; frontend's next runtime drops dev HMR + serves the
//     prebuilt .next/ bundle.
//   * Logs land in ./logs/ relative to project root (PM2's cwd before
//     spawning each app). pm2-logrotate handles size + age cleanup.

const path = require("path");

// Resolve the .bin entry path so PM2 invokes `next` directly via node
// instead of the npm.cmd shim (which PM2 misparses on Windows).
const nextCli = path.resolve(
  __dirname,
  "frontend/node_modules/next/dist/bin/next"
);

// Co-located log dir. pm2-logrotate also touches these files.
const LOG_DIR = path.resolve(__dirname, "logs");

module.exports = {
  apps: [
    {
      name: "whatsapp-backend",
      cwd: "./backend",
      script: "server.js",

      // ---- runtime ----
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      // Cap runaway crash loops. After 50 fast restarts PM2 marks the
      // process `errored` so we notice in `pm2 list` instead of burning
      // CPU forever.
      max_restarts: 50,
      // Crash within this window counts toward max_restarts. Anything
      // shorter is almost always a config error (missing env, port busy).
      min_uptime: "30s",
      // Memory ceiling — Baileys + media buffers occasionally spike. 1G
      // is generous for a single WA pairing; raise if you run several.
      max_memory_restart: "1G",
      // Give server.js's gracefulShutdown handler enough time to drain
      // Socket.IO, end the PG pool, and close Baileys cleanly. The handler
      // self-kills at 25s if drain doesn't complete; we give PM2 30s
      // before SIGKILL.
      kill_timeout: 30_000,
      shutdown_with_message: true,

      // ---- logging ----
      out_file: path.join(LOG_DIR, "whatsapp-backend.out.log"),
      error_file: path.join(LOG_DIR, "whatsapp-backend.err.log"),
      // Prepend ISO timestamps so grep + ELK can scan without parsing pino
      // first. PM2's own line lands BEFORE the pino JSON, never inside it.
      time: true,

      env: {
        NODE_ENV: "production",
      },
    },
    {
      name: "portal-frontend",
      cwd: "./frontend",
      script: nextCli,
      args: "start -p 3000",
      interpreter: "node",

      // ---- runtime ----
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 30,
      min_uptime: "20s",
      max_memory_restart: "1G",
      kill_timeout: 10_000,
      watch: false,

      // ---- logging ----
      out_file: path.join(LOG_DIR, "portal-frontend.out.log"),
      error_file: path.join(LOG_DIR, "portal-frontend.err.log"),
      time: true,

      env: {
        NODE_ENV: "production",
        PORT: "3000",
      },
    },
    {
      // Meet Scheduler (Meet Scheduler/), proxied by the frontend at /meet and
      // framed by /meetings. Settings come from the MEET_ keys in
      // backend/.env (MEET_PUBLIC_BASE_URL=<portal origin>/meet,
      // MEET_CRM_API_URL=<backend>, MEET_GOOGLE_*); see backend/.env.example.
      // Needs Node >= 22.13 (node:sqlite without a flag). One instance only:
      // its rate limits and booking transaction assume a single process.
      name: "meet-scheduler",
      cwd: "./Meet Scheduler",
      script: "src/server.js",
      node_args: "--disable-warning=ExperimentalWarning",

      // ---- runtime ----
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 30,
      min_uptime: "20s",
      max_memory_restart: "300M",
      kill_timeout: 10_000,

      // ---- logging ----
      out_file: path.join(LOG_DIR, "meet-scheduler.out.log"),
      error_file: path.join(LOG_DIR, "meet-scheduler.err.log"),
      time: true,

      env: {
        NODE_ENV: "production",
      },
    },
  ],
};

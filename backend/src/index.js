import express from "express";
import cookie from "cookie";
import { initAuthSchema } from "./auth/db.js";
import { initHrSchema } from "./hr/db.js";
import { initActivitySchema } from "./hr/activity.js";
import { initPresenceSchema } from "./presence/db.js";
import { bootstrapAdmin } from "./auth/bootstrap.js";
import { validateBootEnv } from "./auth/config.js";
import { ensureAvatarDir } from "./hr/photo.service.js";

import authRoutes from "./routes/auth.js";
import usersRoutes from "./routes/users.js";
import systemRoutes from "./routes/system.js";
import employeesRoutes from "./hr/routes/employees.js";
import departmentsRoutes from "./hr/routes/departments.js";
import presenceRoutes from "./presence/routes.js";
import downloadsRoutes from "./routes/downloads.js";
import faceRoutes from "./face/routes.js";
import { initFaceSchema } from "./face/store.js";

export async function mountAuthAndHr(app) {
  const errs = validateBootEnv();
  if (errs.length) {
    for (const e of errs) console.error("env check:", e);
    throw new Error("auth boot env invalid; see logs");
  }
  await initAuthSchema();
  await initHrSchema();
  await initActivitySchema();
  await initPresenceSchema();
  // Before any route: requireAuth() reads these tables when Face unlock is on.
  await initFaceSchema();

  await ensureAvatarDir();

  // bootstrap admin (no-op if at least one admin exists)
  try {
    const r = await bootstrapAdmin();
    if (r.created) console.log(`[auth] bootstrap admin created: id=${r.userId}`);
    else console.log(`[auth] bootstrap admin skipped: ${r.reason}`);
  } catch (e) {
    console.error("[auth] bootstrap failed:", e.message);
  }

  // routers
  app.use("/api/auth", authRoutes);
  app.use("/api/users", usersRoutes);
  app.use("/api/system", systemRoutes);
  app.use("/api/employees", employeesRoutes);
  app.use("/api/departments", departmentsRoutes);
  app.use("/api/presence", presenceRoutes);
  app.use("/api/downloads", downloadsRoutes);
  app.use("/api/face", faceRoutes);
}

export { cookie };

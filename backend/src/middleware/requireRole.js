import { audit, ipOf } from "../auth/audit.js";

export function requireRole(...allowed) {
  return function (req, res, next) {
    const role = req.user?.role;
    if (!role || !allowed.includes(role)) {
      audit({
        eventType: "role.denied",
        actorUserId: req.user?.id || null,
        actorUsername: req.user?.username || null,
        sourceIp: ipOf(req),
        outcome: "failure",
        detail: { method: req.method, path: req.originalUrl, requiredAny: allowed, role: role || null },
      }).catch(() => {});
      return res.status(403).json({ error: "forbidden", code: "role_denied" });
    }
    next();
  };
}

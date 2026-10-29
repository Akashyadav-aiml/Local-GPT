// Tiny TTL cache for session lookups. Cuts a DB round-trip off every authenticated
// request. Safe because session writes (touch/revoke) explicitly invalidate the
// entry, and the TTL is short enough that revocation latency stays bounded even
// if a process forgets to call invalidate().
const TTL_MS = Math.max(0, Number(process.env.SESSION_CACHE_TTL_MS) || 15_000);
const MAX = Math.max(1, Number(process.env.SESSION_CACHE_MAX) || 5_000);

const cache = new Map(); // sid -> { exp, value }

function evictIfFull() {
  if (cache.size <= MAX) return;
  // Cheap LRU: drop oldest insertion (Map preserves insertion order).
  const firstKey = cache.keys().next().value;
  if (firstKey !== undefined) cache.delete(firstKey);
}

export function cacheGet(sid) {
  if (!sid || TTL_MS === 0) return undefined;
  const entry = cache.get(sid);
  if (!entry) return undefined;
  if (entry.exp < Date.now()) {
    cache.delete(sid);
    return undefined;
  }
  return entry.value;
}

export function cacheSet(sid, value) {
  if (!sid || TTL_MS === 0) return;
  cache.set(sid, { exp: Date.now() + TTL_MS, value });
  evictIfFull();
}

export function cacheInvalidate(sid) {
  if (!sid) return;
  cache.delete(sid);
}

export function cacheInvalidateUser(userId) {
  if (userId == null) return;
  for (const [sid, entry] of cache) {
    // loadSession caches `{ session, _absExp, _idleExp }`, so the user sits at
    // value.session.user. Reading value.user (as this did) matched nothing,
    // and revokeAllForUser left revoked sessions usable until the TTL ran out.
    if (entry?.value?.session?.user?.id === userId) cache.delete(sid);
  }
}

export function cacheClear() {
  cache.clear();
}

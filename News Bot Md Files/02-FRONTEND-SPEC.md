# Forex News Module — Frontend Implementation Spec

> Read `00-ARCHITECTURE.md` and `01-BACKEND-SPEC.md` first.
> **Design principle: blend in, don't stand out.** This is a new page inside an existing dark portal with established tokens and a shared shell. It must look like it has always been there — reuse existing components, hooks, and design tokens. Do **not** introduce a new visual identity, new state library, or new dependency.

---

## 1. Pre-flight: confirm what already exists

The architecture report mentions a `/news-bot` stub (`page.tsx` + `loading.tsx`) and a sidebar entry. **Confirm before building** — this decides "replace stub" vs "add fresh":

```
ls frontend/app/news-bot           # does the route folder exist?
grep -ri "news" frontend/components/shell/   # is the nav entry already there?
```

- **If the stub exists:** replace its `EmptyState` with the console (§3); confirm/relabel the nav entry to **Forex News** (§2).
- **If nothing exists:** add the nav item (§2) and create the route folder (§3).

Either way the route can stay `/news-bot` (already scaffolded) or be `/forex-news` (reads better). **Recommendation:** keep `/news-bot` if it's already wired into the sidebar to avoid a second edit; the label the user sees is "Forex News" regardless.

---

## 2. Sidebar nav item

The sidebar (per report, `frontend/components/shell/`) renders a **nav array** of `{ icon, label, href }` items: *4XBO Chat, Employees, Notifications, System Health, Agent Performance, Issues.* Add one entry **below Issues**:

- **Label:** `Forex News`
- **Icon:** a `Newspaper` glyph from the existing icon set (the stub already used this; `lucide-react` is available per the report). If a trending/line-chart glyph reads better next to *System Health*'s waveform, that's fine — match stroke weight of the existing icons.
- **Href:** the route from §1.
- **Active state:** inherited automatically — the shared nav-item component applies the yellow accent + highlighted background when the route matches (same treatment as the active *4XBO Chat* item in the current UI). **Do not hand-style the active state**; let the component do it.

This is a **one-line append** to the nav array. No other shell change.

---

## 3. The page — operator console

Route folder under `frontend/app/<route>/` with `page.tsx` (client component) and a `loading.tsx` (reuse the existing loading skeleton pattern). The page is a **console**, three regions stacked:

```
┌──────────────────────────────────────────────────────────┐
│  Forex News                          as of 14:32 (server)  │  ← header + freshness
├──────────────────────────────────────────────────────────┤
│  Today's major releases                                    │
│  ┌──┬───────┬──────┬────────────────────────┬───────────┐  │
│  │☐ │ 13:30 │ USD ●│ Core CPI m/m           │ 0.4% / 0.3│  │  ← event rows
│  │☐ │ 12:00 │ EUR ●│ ECB Rate Decision      │ 4.25% / … │  │     (checkbox per row)
│  │☑ │ 08:30 │ GBP ●│ GDP q/q                │ 0.6% / 0.5│  │
│  └──┴───────┴──────┴────────────────────────┴───────────┘  │
├──────────────────────────────────────────────────────────┤
│  Send to:  [▾ select groups]  (Sales, VIP, Signals …)      │  ← group picker (multi)
│                                          [ Send selected ]  │  ← action
└──────────────────────────────────────────────────────────┘
```

### 3.1 Header
- Title "Forex News".
- **Freshness line:** `as of HH:MM` from the response `as_of` field. Server-local time. Quiet, secondary text.

### 3.2 Event list — `GET /api/news/released-today`
- One **row per event**, each with a **checkbox** (left).
- Columns: **time** (server-local), **currency** (+ small impact dot/badge), **title**, **actual vs forecast** (e.g. `0.4% / 0.3%`). The *actual* is the salient value once released — give it visual weight.
- **Order:** most-recent-first (matches backend).
- **Impact badge:** high = the portal's strongest accent (likely the yellow/red token); medium (if shown per D8) = muted. Use **existing color tokens only** — no hex in components (house convention).
- **Select-all** checkbox in the header row is a nice-to-have.
- **Empty state:** when no high-impact event has released yet today, show a calm, directive empty state in the interface's voice — e.g. *"No major releases yet today. Check back after the next scheduled event."* (Not an apology, not mood — direction. Per UX-copy guidance.)

### 3.3 Group picker — `GET /api/news/groups`
- A **multi-select** of `news_groups` (friendly `display_name`, not raw JIDs). Reuse an existing select/dropdown component from `components/`; do not build a bespoke one.
- The operator picks **one or more** groups per send.

### 3.4 Send action — `POST /api/news/send`
- Button label: **"Send selected"** (active voice; says exactly what happens). Disabled until ≥1 event **and** ≥1 group are selected.
- On click: POST `{ eventIds, groupJids }` with the **CSRF token** (double-submit — the app already wires this; reuse the existing mutating-request helper in `lib/api.ts`). This route is role-gated server-side; the button may also be hidden for non-operator roles using the existing session/role context.
- **Result handling:** show a per-group toast/summary from the response — `Sent to N groups` / `Skipped (already sent): …` / `Failed: …`. Keep the action name consistent through the flow: the button says **Send**, the success toast says **Sent** (per UX-copy consistency rule).
- After a successful send, optionally mark sent events with a subtle "sent" indicator (drawn from `news_deliveries` on next load) so the operator doesn't re-send by accident — the backend dedup already prevents double-send, this is just UX clarity.

---

## 4. Data layer — no new state library

- **Fetching:** reuse the existing `lib/api.ts` client and the codebase's hook pattern (`useChats`, `useMessages`, …). Add a small `useNewsReleasedToday()` / `useNewsGroups()` in the same style if hooks are the norm, or call `api.ts` directly in the page — match whatever Issues does.
- **Server is source of truth:** fetch on mount (and on `visibilitychange` if that's the app pattern). **No real-time** — there is no `news:*` socket event (non-goal). The page does not subscribe to `RealtimeProvider` for news.
- **State:** local component state for selections (checked events, chosen groups). React `useState` only — **no Redux/Zustand/MobX**, consistent with the app.

---

## 5. Styling & content conventions

- **Tokens only:** colors from `globals.css` / `tailwind.config.js`. **No hex in components** (house convention). Reuse existing spacing, radius, and typography scales — the page should be visually indistinguishable in "family" from Issues/Notifications.
- **Native shell:** the page renders inside the Capacitor WebView too. Keep it responsive; gate any platform-specific behavior behind `isNativeApp()` if needed (unlikely for this page).
- **Copy:** sentence case, plain verbs, active voice. Labels name what the operator controls ("Send selected", "Send to"), never system internals. Empty/error states give direction, not apology.
- **Accessibility floor:** checkboxes and the group select must be keyboard-operable with visible focus; the Send button has an accessible name; respect reduced motion. (Quality floor, not extra polish.)

---

## 6. Files touched

**New:** `frontend/app/<route>/page.tsx`, `frontend/app/<route>/loading.tsx` (if not already present as a stub). Optionally `frontend/lib/hooks/useNews*.ts` matching the existing hook style.

**Edited (append-only):** the sidebar nav array in `frontend/components/shell/…` — **one entry**.

**Not touched:** `RealtimeProvider`, `CompanySessionProvider`, other contexts, any existing page, the design tokens themselves (consume, don't change).

---

## 7. Phase-1 acceptance (frontend)

- [ ] "Forex News" appears below Issues, correct icon, correct active-state on navigation.
- [ ] Page loads today's high-impact released events, most-recent-first, with a freshness line.
- [ ] Each row is selectable; group multi-select is populated from `news_groups`.
- [ ] "Send selected" is disabled until ≥1 event + ≥1 group; sends with CSRF; shows per-group result.
- [ ] Empty and error states render with directive copy.
- [ ] Visually consistent with Issues/Notifications (tokens, spacing, type); responsive in the native shell.
- [ ] No new dependency, no new state library, no socket subscription for news.

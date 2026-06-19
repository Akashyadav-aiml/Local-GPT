# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A local, single-user, ChatGPT-style web app for chatting with local LLMs through [Ollama](https://ollama.com). Next.js 15 (App Router) · React 19 · TypeScript (strict) · Tailwind · shadcn/ui · Zustand. Storage is one local **SQLite file** (`data/ollama-chat.db`) via Node's built-in `node:sqlite` — no external DB, no auth, no cloud, no telemetry. The only network traffic is the app ↔ the local Ollama daemon.

`README.md` has the deepest architectural narrative (with diagrams) — read it for the full picture. This file captures commands and the points where the code has since moved past the README.

## Commands

- `npm run dev` — dev server at http://localhost:3000
- `npm run build` / `npm run start` — production build / serve
- `npm run lint` — ESLint (`next lint`)
- `npm run typecheck` — `tsc --noEmit` (do this after non-trivial changes; the project is strict TS)
- `start.bat` / `stop.bat` (Windows) — launcher (installs deps on first run, warns if Ollama is down, opens the browser) and a port-3000 killer

**No test runner is configured.** Verify changes with `npm run typecheck` + `npm run lint`.

**Requires Node 22.5+ (24+ recommended)** — `node:sqlite` does not exist on older Node.

## Architecture essentials

Strict one-way dependency flow — preserve it when adding code:

```
components → store (Zustand) → lib/api-client + services/ollama → app/api/* routes → (lib/db | Ollama proxy)
```

- **`src/types/index.ts`** — single source of truth; pure types, no runtime imports.
- **`src/lib/db/*`** — the ONLY code that touches SQLite. Server-only. `client.ts` owns `getDb()`, the schema, and idempotent migrations (`CREATE TABLE IF NOT EXISTS` + `ensureColumn`). One repository file per table.
- **`src/lib/serialize.ts`** — server-only pure mappers, the single place SQLite rows (snake_case, null-prototype, `unknown` values) are coerced into domain types from `@/types`. Never touches the DB.
- **`src/app/api/*`** — thin handlers: validate → call a repo or the Ollama proxy → shape the response. Components never fetch directly.
- **`src/store/*`** — `chat-store`, `settings-store`, `model-store`. The only place that mutates app state and the only consumer of `api-client`. `chat-store` always updates the target chat **by id** (safe to switch chats mid-stream) and owns the active `AbortController`. `Providers` bootstraps in order: settings → models → conversations; `useHydrated()` gates render on the conversation load.

**Streaming is decoupled from persistence:** the user message + an empty assistant placeholder are written to SQLite *before* generation; tokens stream into memory only (no per-token DB write); the assistant message is `PATCH`ed once with final content + stats on completion.

**The proxy avoids CORS:** the browser only ever calls same-origin `/api/*`. `POST /api/chat` builds Ollama's body (system prompt prepended, temperature / top-p / `num_predict`) and pipes the NDJSON stream straight back; `AbortController` propagates to cancel upstream. `GET /api/models` forwards `/api/tags`; `GET /api/health` pings Ollama (polled every 15s).

## Beyond the README (newer features)

The README predates these — trust the code here:

- **File attachments / document extraction.** `POST /api/extract` + `src/lib/extract.ts` (server-only) turn uploaded PDFs (`unpdf`), DOCX (`mammoth`), and a broad set of text/code files into plain text, capped at `MAX_DOCUMENT_CHARS`. Images are NOT extracted — they're base64-encoded client-side and sent to vision models. Persisted in the `attachments` table (`kind` = `image` | `document`; images store `data_url`, documents store extracted `text`) via `src/lib/db/attachments.ts`. Client side: `src/hooks/use-file-upload.ts`, `components/chat/message-attachments.tsx`.
- **Vision model capabilities.** `src/lib/model-capabilities.ts` (client-safe) is the single source of truth for whether a model accepts images — Ollama's reported `vision` capability wins, else a known-family name allowlist (`VISION_MODEL_PATTERNS`). Image data must never be sent to a text-only model; the composer, model selector, and chat store all consult this.
- **Pinned conversations.** `conversations.pinned` column (added via `ensureColumn` migration in `client.ts`).

## Config

Server-side `.env` only: `OLLAMA_BASE_URL` (default `http://localhost:11434`), `OLLAMA_MODELS` (comma list surfaced first; empty = all), `OLLAMA_TIMEOUT_MS` (model-list/health timeout; not streaming). Note: `.env.example`'s closing comment claiming "no database / localStorage" is **stale** — storage is SQLite.

## Conventions

- Path alias `@/*` → `src/*`.
- shadcn/ui components live in `src/components/ui` (configured via `components.json`); use `cn()` from `src/utils`.
- Theme stays in `next-themes` (localStorage) — the one deliberate exception to DB-backed state, to avoid a first-paint flash. Everything else (settings, generation params, selected model) is DB-backed, not localStorage-persisted.
- DB timestamps are epoch-ms integers; `messages.stats` is JSON-encoded `GenerationStats`.

# Ollama Chat

A local, single-user, ChatGPT-style web app for chatting with local LLMs through [Ollama](https://ollama.com). It streams tokens in real time, renders rich Markdown (code, tables, math, Mermaid), and persists every conversation in a **local SQLite database** on your machine.

> Next.js 15 (App Router) · React 19 · TypeScript (strict) · Tailwind CSS · shadcn/ui · Framer Motion · Zustand · SQLite (Node's built-in `node:sqlite`)

---

## Table of contents

1. [Features](#features)
2. [What this app does *not* use](#what-this-app-does-not-use)
3. [Architecture](#architecture)
4. [Folder structure](#folder-structure)
5. [Data & storage (SQLite)](#data--storage-sqlite)
6. [Ollama integration & the proxy](#ollama-integration--the-proxy)
7. [State management](#state-management)
8. [Getting started](#getting-started)
9. [Configuration](#configuration)
10. [Scripts](#scripts)
11. [Deployment](#deployment)
12. [Performance notes](#performance-notes)
13. [FAQ & troubleshooting](#faq--troubleshooting)

---

## Features

**Chat experience**
- Real-time **token streaming** with a typing cursor animation
- **Stop generation**, **regenerate**, and **retry** failed messages
- **Auto-scroll** that yields when you scroll up
- **Optimistic UI** — your message and the assistant placeholder appear instantly

**Markdown**
- GFM **tables**, lists, blockquotes
- **Code blocks** with syntax highlighting, **copy** and **download** buttons, and line numbers
- **Math** (KaTeX) and **Mermaid diagrams**

**Conversations**
- Sidebar with **New Chat**, searchable history, **rename**, and **delete**
- Date-grouped list (Today / Yesterday / Previous 7 days / …)
- Fully **responsive** — the sidebar becomes a drawer on mobile

**Models**
- **Auto-detects** the models installed on your Ollama server
- **Model selector** with live status and context length; **switch instantly**
- **Health indicator** with polling that auto-recovers

**Settings**
- **Temperature**, **Top-P**, **Max tokens**, custom **system prompt**
- **Theme** selector (light / dark / system) and **default model**
- All saved to the database

---

## What this app does *not* use

It's a private, single-user tool, so it deliberately avoids:

- ❌ No **client/server databases** — no Postgres, MySQL, MongoDB, Supabase, or Firebase. Storage is a single local **SQLite file** via Node's built-in `node:sqlite` (zero native dependencies, no ORM).
- ❌ No **authentication** and no **multi-user** architecture.
- ❌ No **cloud**, telemetry, or external API calls. The only network traffic is between the app and your local Ollama daemon.

> Switched from the earlier browser-localStorage approach to SQLite so history survives across browsers/devices on the same machine and can be backed up as one file.

---

## Architecture

A single Next.js app. The browser holds only transient UI state; the server owns the SQLite database and a thin proxy to Ollama (so the browser never hits a cross-origin endpoint).

```mermaid
flowchart LR
    subgraph Browser["Browser"]
        UI["React 19 components<br/>chat · sidebar · markdown · models · settings"]
        Store["Zustand stores<br/>chat · settings · model"]
        ApiClient["lib/api-client + services/ollama"]
        UI <--> Store
        Store <--> ApiClient
    end

    subgraph Server["Next.js server"]
        Routes["Route handlers<br/>/api/conversations · /api/settings · /api/chat · /api/models · /api/health"]
        Repos["lib/db repositories"]
        Proxy["Ollama proxy"]
        Routes --> Repos
        Routes --> Proxy
    end

    DB[("SQLite<br/>data/ollama-chat.db")]
    Ollama["Ollama daemon<br/>localhost:11434"]

    ApiClient -- "fetch /api/*" --> Routes
    Repos -- "node:sqlite" --> DB
    Proxy -- "HTTP /api/chat · /api/tags" --> Ollama
```

**One chat turn**

```mermaid
sequenceDiagram
    participant U as User
    participant S as chat-store
    participant DB as /api/conversations (SQLite)
    participant P as /api/chat (proxy)
    participant O as Ollama

    U->>S: sendMessage("...")
    S->>S: optimistic user + empty assistant message
    S->>DB: POST messages (persist user + placeholder)
    S->>P: streamChat(req)
    P->>O: POST /api/chat (stream:true)
    loop per token
        O-->>P: NDJSON chunk
        P-->>S: onToken(content)  (in-memory only — no per-token DB write)
    end
    O-->>P: {done, stats}
    S->>DB: PATCH assistant message (final content + stats)
```

### Layering rules

- **`src/types`** — single source of truth; pure types, no runtime imports.
- **`src/lib/db`** — the only code that touches SQLite (`getDb()` + repositories). Server-only.
- **`src/app/api/*`** — thin route handlers: validate → call a repo (or the Ollama proxy) → shape the response.
- **`src/lib/api-client` + `src/services/ollama`** — the only client code that calls `/api/*`.
- **`src/store`** — Zustand stores; the only place that mutates app state and the only consumer of the client API.
- **Components** read state and dispatch store actions — they never fetch directly.

Dependency flow is one-way: `components → store → api-client → routes → (db | ollama proxy)`.

---

## Folder structure

```
src/
├── app/
│   ├── api/
│   │   ├── conversations/
│   │   │   ├── route.ts                       # GET list · POST create
│   │   │   └── [id]/
│   │   │       ├── route.ts                   # PATCH rename · DELETE
│   │   │       └── messages/
│   │   │           ├── route.ts               # POST append
│   │   │           └── [messageId]/route.ts   # PATCH · DELETE
│   │   ├── settings/route.ts                  # GET · PATCH
│   │   ├── chat/route.ts                      # POST — Ollama streaming proxy
│   │   ├── models/route.ts                    # GET — forwards /api/tags
│   │   └── health/route.ts                    # GET — online/offline ping
│   ├── globals.css · layout.tsx · page.tsx · loading.tsx · error.tsx
├── components/
│   ├── chat/ · sidebar/ · markdown/ · models/ · settings/ · ui/
│   ├── theme-provider.tsx · providers.tsx     # theme + tooltips + DB bootstrap
├── hooks/                                      # useDebounce, useMediaQuery, useCopyToClipboard, useAutoScroll
├── lib/
│   ├── db/
│   │   ├── client.ts                          # node:sqlite connection + schema
│   │   ├── conversations.ts · messages.ts · settings.ts   # repositories
│   ├── serialize.ts                           # SQLite row -> domain mappers
│   └── api-client.ts                          # typed fetch wrappers for the DB API
├── services/ollama/                           # config, client, chat (stream), models
├── store/                                      # chat-store, settings-store, model-store, useHydrated
├── types/                                      # shared domain + Ollama wire types
└── utils/                                      # cn(), formatBytes/formatContext, date grouping, deriveTitle
data/
└── ollama-chat.db                              # the SQLite database (gitignored)
```

---

## Data & storage (SQLite)

Everything is stored in one SQLite file at **`data/ollama-chat.db`**, opened with Node's built-in synchronous `node:sqlite` (`DatabaseSync`) — no native compilation, no ORM. The schema is created on first run (`CREATE TABLE IF NOT EXISTS`), and `PRAGMA journal_mode = WAL` + `foreign_keys = ON` are enabled.

```sql
conversations(id TEXT PK, title TEXT, model TEXT, created_at INTEGER, updated_at INTEGER)
messages(id TEXT PK, conversation_id TEXT FK->conversations ON DELETE CASCADE,
         role TEXT, content TEXT, model TEXT NULL, stats TEXT NULL, created_at INTEGER)
settings(id TEXT PK 'singleton', temperature REAL, top_p REAL, max_tokens INTEGER,
         selected_model TEXT, system_prompt TEXT, updated_at INTEGER)
```

- Timestamps are epoch-ms integers; `stats` is JSON-encoded `GenerationStats`.
- Deleting a conversation **cascades** to its messages.
- Transient flags (`isStreaming`, `error`) are client-only and never persisted.
- Theme is the one exception — it stays in `next-themes` (localStorage) to avoid a first-paint flash.

**Persistence is decoupled from streaming:** the user message + an empty assistant placeholder are written before generation; tokens stream into memory only; the assistant message is `PATCH`ed once with its final content + stats on completion. No per-token database writes.

> On first launch the app performs a **one-time migration** of any chats left in the old localStorage build into SQLite, then clears those keys.

---

## Ollama integration & the proxy

The client only ever calls same-origin `/api/*`; the proxy forwards to Ollama. This avoids browser CORS entirely (no `OLLAMA_ORIGINS` setup).

- **`POST /api/chat`** — builds Ollama's chat body (system prompt prepended; temperature/top-p/`num_predict`), opens a streaming request to `${OLLAMA_BASE_URL}/api/chat`, and **pipes the NDJSON response straight back**. An `AbortController` (Stop / tab close) propagates through to cancel the upstream generation.
- **`GET /api/models`** — forwards `${OLLAMA_BASE_URL}/api/tags`; the client maps the result to labelled `ModelInfo` with context lengths.
- **`GET /api/health`** — pings Ollama with a short timeout and reports `online`/`offline`; polled every 15 s so the UI auto-recovers.

---

## State management

Three Zustand stores (`src/store`), all **database-backed** (no localStorage persistence):

- **`useChatStore`** — `chats`, `currentChatId`, plus `loadConversations`, `newChat`, `selectChat`, `deleteChat`, `renameChat`, `sendMessage`, `stopGeneration`, `regenerate`, `retryLast`. Owns the active `AbortController` and always updates the target chat **by id**, so switching chats mid-stream is safe.
- **`useSettingsStore`** — generation parameters, system prompt, and selected model; optimistic updates `PATCH`ed to the DB.
- **`useModelStore`** — installed models, health, and polling (runtime only).

`Providers` bootstraps them on mount in order — **settings → models → conversations** — and `useHydrated()` gates rendering on the conversation load so the UI shows skeletons until the DB read completes.

---

## Getting started

### Prerequisites

- **Node.js 22.5+ or 24+** (required for the built-in `node:sqlite` module)
- **[Ollama](https://ollama.com/download)** installed and running
- At least one model pulled:

```bash
ollama pull llama3.2:3b      # small + fast 3B (recommended to start)
# optional extras the UI labels nicely:
ollama pull qwen2.5:3b
ollama pull deepseek-r1
ollama pull mistral
ollama pull gemma
```

Verify Ollama is up: `curl http://localhost:11434/api/tags`

### Install & run

```bash
npm install
cp .env.example .env     # defaults are fine for local dev
npm run dev
```

Open <http://localhost:3000>. The SQLite file is created automatically at `data/ollama-chat.db` on first request — no migration step.

---

## Configuration

Set in `.env` (read **server-side** only):

| Variable | Default | Purpose |
| --- | --- | --- |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Ollama daemon URL |
| `OLLAMA_MODELS` | `llama3,qwen,deepseek-r1,mistral,gemma` | Models surfaced first (empty = all installed) |
| `OLLAMA_TIMEOUT_MS` | `30000` | Timeout for model-list / health calls |

The database location is fixed at `data/ollama-chat.db` (relative to the project root).

---

## Scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start the dev server |
| `npm run build` | Production build |
| `npm run start` | Run the production build |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |

---

## Deployment

This is a desktop-style local tool; the simplest deployment is local:

```bash
npm run build
npm run start        # serves http://localhost:3000
```

Notes:
- The host must run **Node 22.5+/24** (for `node:sqlite`) and be able to reach an Ollama daemon (`OLLAMA_BASE_URL`).
- The SQLite database lives at `data/ollama-chat.db` — back it up or move it by copying that file (plus the `-wal`/`-shm` siblings if present).
- Keep `npm run dev` for local use only; bind to localhost (`npm run dev -- -H 127.0.0.1`) if you don't want it reachable on your LAN.

---

## Performance notes

- **Virtualized message list** (`@tanstack/react-virtual`) — only visible messages render.
- **`React.memo` rows + `useMemo`/`useCallback`** — streaming re-renders only the active message.
- **Optimistic updates** + **no per-token DB writes** — the UI never waits on the network or disk during streaming.
- **Debounced search** and **lazy-loaded** syntax highlighter / Mermaid keep the initial bundle small.
- **WAL mode** keeps reads fast and concurrent with the single writer.

---

## FAQ & troubleshooting

**The model list is empty / "is Ollama running?"**
Ensure `ollama serve` is running and `curl http://localhost:11434/api/tags` returns models. Check `OLLAMA_BASE_URL` in `.env`.

**Where is my chat history stored?**
In `data/ollama-chat.db` on this machine. It's never uploaded anywhere except to your local Ollama. Inspect it with any SQLite tool.

**`node:sqlite` errors on startup.**
You're on Node < 22.5. Upgrade to Node 22.5+ (24+ recommended).

**How do I reset everything?**
Stop the app and delete `data/ollama-chat.db` (and any `-wal`/`-shm` files), or delete individual chats from the sidebar. The schema is recreated on next launch.

**Streaming stalls or never starts.**
Confirm the model is pulled. The first token of a cold model can take a few seconds while it loads into memory.
```

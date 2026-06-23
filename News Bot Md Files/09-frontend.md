# 09 — Frontend

Next.js 15 (App Router) + TypeScript + Tailwind + shadcn/ui + TanStack Query. The frontend
is a **pure client** of the API — no business logic, no direct DB access. Mock auth only.

---

## 1. Pages

| Route | Purpose |
|-------|---------|
| `/dashboard` | Overview: recent strategies, recent backtests, quick metrics |
| `/strategies` | List + create strategies; `/strategies/[id]` shows DSL + versions |
| `/backtests` | List runs; `/backtests/[id]` shows metrics, equity curve, trades table |
| `/reports` | List reports; `/reports/[id]` renders summary + sections |
| `/chat` | AI strategy generation: prompt → DSL preview → save as strategy |

---

## 2. Data fetching

- **TanStack Query** for all server state. One hook per resource in `src/hooks/`:
  `useStrategies`, `useStrategy(id)`, `useCreateStrategy`, `useBacktest(id)`,
  `useRunBacktest`, `useReport(id)`, `useGenerateStrategy`.
- A typed fetch wrapper in `src/lib/api.ts` injects the mock auth header and parses the
  standard error envelope.
- Query keys mirror REST paths, e.g. `["strategies"]`, `["strategies", id]`,
  `["backtests", id, "equity-curve"]`.
- Backtest detail polls while `status !== "done"` (TanStack `refetchInterval`).

```ts
// src/lib/api.ts (shape)
export async function apiGet<T>(path: string, params?: Record<string,unknown>): Promise<T> { ... }
export async function apiPost<T>(path: string, body: unknown): Promise<T> { ... }
// always sets Authorization: Bearer <mock token>; throws ApiError on !ok
```

---

## 3. Key components

| Component | Notes |
|-----------|-------|
| `components/layout/Shell` | sidebar nav + top bar |
| `components/strategy/DslViewer` | pretty-prints validated DSL (read-only JSON tree) |
| `components/strategy/DslEditor` | edits DSL with inline validation errors from 422 details |
| `components/charts/EquityCurve` | line chart of equity + drawdown |
| `components/charts/CandleChart` | OHLC chart for market data preview |
| `components/backtest/MetricsCards` | total return, win rate, Sharpe, max DD, profit factor |
| `components/backtest/TradesTable` | paginated trades from `/backtests/{id}/trades` |
| `components/report/ReportView` | renders summary + sections (metrics/text kinds) |
| `components/chat/StrategyChat` | prompt box → calls `/ai/generate-strategy` → DSL preview → "Save" |

All primitives come from shadcn/ui (`components/ui/`).

---

## 4. Chat → strategy flow

```
user prompt
  → useGenerateStrategy() → POST /ai/generate-strategy
  → show DslViewer(dsl) + explanation
  → "Save as strategy" → POST /strategies { name, dsl }
  → navigate to /strategies/[id]
```

The UI shows the DSL, never code. Validation errors (if any) surface inline.

---

## 5. Mock authentication

`src/lib/auth.ts` provides a fixed demo user and token. A client provider exposes
`useAuth()` returning `{ user, token }`. The API wrapper attaches
`Authorization: Bearer demo`. No login screen, no real identity — by design for the MVP.

---

## 6. Types

- Hand-written TypeScript types in `src/types/` mirroring the API contracts, or generated
  from the backend OpenAPI schema (`/openapi.json`) for drift safety.

---

## 7. Conventions

- Server state via TanStack Query; local UI state via React state.
- No business rules client-side — display, input, and orchestration of API calls only.
- Loading/empty/error states for every query.
- Charts render progressively; large trade tables paginate.

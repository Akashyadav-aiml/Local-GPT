# 12 — Build Phases

Incremental delivery. Each phase ends with something runnable and testable. Do **not**
start implementation before Phases 0–1 (structure + contracts) are locked.

---

## Phase 0 — Skeleton & contracts (foundation)

- Create the monorepo folder structure ([docs/02](02-folder-structure.md)).
- Define `shared/` (config, errors, types, DB factories).
- Write Pydantic API schemas and the DSL schema/validator stubs.
- Stand up Docker Compose with empty `api` returning `/health`.
- **Exit criteria:** `docker compose up` runs; `/health` 200; folder tree matches docs.

## Phase 1 — Strategy management + DSL

- Implement `dsl/schema.py`, `dsl/registry.py`, `dsl/validator.py`.
- `strategy_service`: interface, service, `PgStrategyRepository`, versions.
- API routers for `/strategies`.
- PostgreSQL migrations for `users`, `strategies`, `strategy_versions`.
- **Exit criteria:** create/list/get/update strategies; invalid DSL rejected with 422 details.

## Phase 2 — Market data

- `MarketDataProvider` interface + `MockMarketDataProvider`.
- `ClickHouseCandleRepository` + cache-aside via Redis.
- `GET /market-data/candles`; ClickHouse `candles` migration.
- **Exit criteria:** candle endpoint returns deterministic mock OHLCV; second call hits cache.

## Phase 3 — Backtest engine

- `engine/`: indicators, compiler, graph, execution, metrics.
- `backtest_service`: orchestrator + PG/CH repositories.
- API routers for `/backtests` (+ trades, equity-curve); CH `trades`, `equity_curve`.
- **Exit criteria:** POST backtest → metrics computed; trades + equity curve persisted/fetchable.

## Phase 4 — Reports

- `report_service`: assemble metrics + narrative into sections.
- API routers for `/reports`; PG `reports` migration.
- **Exit criteria:** create/get report tied to a backtest with summary + sections.

## Phase 5 — AI service

- `ai_service`: OpenAI client wrapper, prompts, generation + repair loop, analysis.
- API routers for `/ai/generate-strategy`, `/ai/analyze-strategy`.
- Wire report narrative to use `ai_service`.
- **Exit criteria:** prompt → validated DSL (or clean 422); analysis text returned.

## Phase 6 — MCP server

- `mcp_service`: FastMCP server, `api_client`, five tools.
- Compose `mcp` service.
- **Exit criteria:** tools callable from an MCP client; each maps 1:1 to an API endpoint;
  no business logic in tools.

## Phase 7 — Frontend

- Next.js app, shadcn/ui, TanStack Query, mock auth.
- Pages: dashboard, strategies, backtests, reports, chat.
- Components: DSL viewer/editor, equity/candle charts, metrics cards, trades table, chat.
- **Exit criteria:** full UX loop — generate/create strategy → backtest → view metrics &
  equity curve → generate report.

## Phase 8 — Hardening

- Unit/integration/e2e tests across the seams.
- Central exception handling, structured logging, OpenAPI polish.
- README + dev docs final pass.
- **Exit criteria:** green test suite; documented smoke test passes end-to-end.

---

## Dependency order

```
Phase 0 ─▶ 1 ─▶ 2 ─▶ 3 ─▶ 4
                     │
                     └──▶ 5 ─▶ 6
1,3,4,5 ───────────────────▶ 7 ─▶ 8
```

Phases 2 and 5 can proceed in parallel with others once Phase 1 lands, because their
boundaries are interfaces, not shared code.

# Trader Research Platform (MVP)

An AI-native trading **research** platform inspired by Trader.dev. This repository is a
clean, modular MVP architecture designed to scale into a full quant research stack
(MCP server, AI research agents, backtesting, paper/live trading, walk-forward,
Monte Carlo, optimization) without rewrites.

> **Scope guardrail.** This is a **research/backtesting prototype**, not a live trading
> system. No broker integrations, no live order routing, no money movement.

---

## What this MVP does

1. **Strategy Management** — CRUD over strategies stored as a JSON DSL.
2. **Strategy DSL** — a JSON contract that compiles into an execution graph (never raw Python).
3. **Historical Market Data** — candle endpoint behind a provider abstraction (mock provider for now).
4. **Backtesting Engine** — DSL → Compiler → Execution Engine → Metrics Engine.
5. **Research Reports** — persisted backtest results + AI commentary.
6. **MCP Server** — exposes `create_strategy`, `backtest_strategy`, `analyze_strategy`, `generate_report`, `market_data` as thin clients over the backend API.
7. **Basic AI Strategy Generation** — natural-language prompt → **validated DSL** (never executable code).

## What this MVP explicitly does NOT do

Live trading · broker integrations · multi-tenancy · Kubernetes · billing · notifications.

---

## Tech stack

| Layer      | Technology |
|------------|------------|
| Frontend   | Next.js 15, TypeScript, Tailwind, shadcn/ui, TanStack Query |
| Backend    | FastAPI, Python 3.13, Pydantic v2 |
| Database   | PostgreSQL (transactional: strategies, backtests, reports) |
| Analytics  | ClickHouse (candles, trades, equity curves — high-volume time series) |
| Cache      | Redis (backtest job state, market-data caching) |
| Containers | Docker Compose |
| AI         | OpenAI SDK |
| MCP        | FastMCP |

---

## Documentation index

Read in this order:

| # | Doc | Purpose |
|---|-----|---------|
| 1 | [docs/01-architecture.md](docs/01-architecture.md) | System architecture, service boundaries, patterns (DI, repository, service layer), C4-style diagrams |
| 2 | [docs/02-folder-structure.md](docs/02-folder-structure.md) | Complete monorepo folder tree with rationale |
| 3 | [docs/03-database-schema.md](docs/03-database-schema.md) | PostgreSQL + ClickHouse schemas and migrations |
| 4 | [docs/04-strategy-dsl.md](docs/04-strategy-dsl.md) | DSL grammar, validation rules, compilation to execution graph |
| 5 | [docs/05-api-contracts.md](docs/05-api-contracts.md) | REST API contracts for every service |
| 6 | [docs/06-backtest-engine.md](docs/06-backtest-engine.md) | Compiler → Execution → Metrics pipeline design |
| 7 | [docs/07-ai-service.md](docs/07-ai-service.md) | Prompt → DSL generation, guardrails, validation loop |
| 8 | [docs/08-mcp-server.md](docs/08-mcp-server.md) | FastMCP tool definitions, mapping to backend APIs |
| 9 | [docs/09-frontend.md](docs/09-frontend.md) | Pages, components, data fetching, mock auth |
| 10 | [docs/10-docker-compose.md](docs/10-docker-compose.md) | Container topology and compose file |
| 11 | [docs/11-local-development.md](docs/11-local-development.md) | Setup, run, and verification steps |
| 12 | [docs/12-build-phases.md](docs/12-build-phases.md) | Incremental delivery plan (phase-by-phase) |

---

## Architecture at a glance

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Next.js 15  │     │  MCP Server  │     │  OpenAI SDK  │
│  (frontend)  │     │  (FastMCP)   │     │              │
└──────┬───────┘     └──────┬───────┘     └──────▲───────┘
       │ HTTP/JSON          │ HTTP/JSON          │
       └──────────┬─────────┘                    │
                  ▼                               │
          ┌───────────────┐                       │
          │  FastAPI API  │  (composition root,   │
          │   (gateway)   │   DI container)       │
          └───────┬───────┘                       │
                  │ service interfaces            │
   ┌──────────┬───┼───────────┬──────────┬────────┘
   ▼          ▼   ▼           ▼          ▼
strategy   market backtest  report     ai
service    data   service   service    service
           service
   │          │      │          │          
   ▼          ▼      ▼          ▼          
┌──────┐  ┌────────┐ (uses    ┌──────┐    
│ PG   │  │ClickH. │  others) │ PG   │    
└──────┘  └────────┘          └──────┘    
   ▲          ▲
   └── Redis ─┘ (cache + job state)
```

Each `*_service` is a self-contained package exposing an **interface** (Protocol/ABC).
The API layer is the **composition root**: it wires concrete implementations into
interfaces via dependency injection. The MCP server and frontend are pure clients —
they hold **no business logic**.

---

## Quick start

```bash
git clone <repo> && cd trader-platform
cp .env.example .env
docker compose up --build
```

Then open:

- Frontend: http://localhost:3000
- API docs (OpenAPI): http://localhost:8000/docs
- MCP server: http://localhost:8080 (stdio/HTTP transport)

Full instructions: [docs/11-local-development.md](docs/11-local-development.md).

---

## License

Prototype / internal. Not for production trading use.

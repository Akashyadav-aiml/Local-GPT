# 02 — Folder Structure

A monorepo. Backend services are separate Python packages under `backend/`. Each service
is self-contained: `interface.py`, `service.py`, `repository.py` (+ impl), `models.py`.

```
trader-platform/
├── README.md
├── .env.example
├── docker-compose.yml
├── Makefile
│
├── docs/                              # all specification docs (this set)
│
├── backend/
│   ├── pyproject.toml                 # single project, multiple packages
│   ├── poetry.lock | uv.lock
│   │
│   ├── shared/                        # cross-cutting, no business logic
│   │   ├── __init__.py
│   │   ├── config.py                  # Settings (Pydantic BaseSettings)
│   │   ├── errors.py                  # typed domain exceptions
│   │   ├── types.py                   # common value objects (Symbol, Timeframe, Money)
│   │   ├── logging.py
│   │   └── db/
│   │       ├── postgres.py            # async pool factory
│   │       ├── clickhouse.py          # CH client factory
│   │       └── redis.py               # redis client factory
│   │
│   ├── api/                           # COMPOSITION ROOT + HTTP gateway
│   │   ├── __init__.py
│   │   ├── main.py                    # FastAPI app, lifespan, exception handlers
│   │   ├── dependencies.py            # DI container; get_*_service providers
│   │   ├── auth.py                    # mock auth (header/JWT stub)
│   │   ├── schemas/                   # request/response Pydantic models
│   │   │   ├── strategy.py
│   │   │   ├── market_data.py
│   │   │   ├── backtest.py
│   │   │   ├── report.py
│   │   │   └── ai.py
│   │   └── routers/
│   │       ├── strategies.py
│   │       ├── market_data.py
│   │       ├── backtests.py
│   │       ├── reports.py
│   │       └── ai.py
│   │
│   ├── strategy_service/
│   │   ├── __init__.py
│   │   ├── interface.py               # StrategyServiceProtocol
│   │   ├── service.py                 # StrategyService
│   │   ├── repository.py              # StrategyRepository (interface)
│   │   ├── repository_pg.py           # PgStrategyRepository
│   │   ├── models.py                  # Strategy, StrategyVersion (domain)
│   │   └── dsl/
│   │       ├── schema.py              # DSL Pydantic models (the grammar)
│   │       ├── validator.py           # DslValidator (schema + semantic)
│   │       └── registry.py            # allowed indicators / operators
│   │
│   ├── market_data_service/
│   │   ├── __init__.py
│   │   ├── interface.py               # MarketDataServiceProtocol
│   │   ├── service.py                 # MarketDataService (cache-aside)
│   │   ├── repository.py              # CandleRepository (interface)
│   │   ├── repository_ch.py           # ClickHouseCandleRepository
│   │   ├── models.py                  # Candle
│   │   └── providers/
│   │       ├── base.py                # MarketDataProvider (interface)
│   │       ├── mock.py                # MockMarketDataProvider (MVP)
│   │       ├── oanda.py               # stub for future
│   │       ├── binance.py             # stub for future
│   │       └── polygon.py             # stub for future
│   │
│   ├── backtest_service/
│   │   ├── __init__.py
│   │   ├── interface.py               # BacktestServiceProtocol
│   │   ├── service.py                 # BacktestService (orchestrator)
│   │   ├── repository.py              # BacktestRepository (interface)
│   │   ├── repository_pg.py           # metadata + metrics
│   │   ├── repository_ch.py           # trades + equity curve points
│   │   ├── models.py                  # Backtest, Trade, EquityPoint, Metrics
│   │   └── engine/
│   │       ├── compiler.py            # DslCompiler -> ExecutionGraph
│   │       ├── graph.py               # ExecutionGraph node types
│   │       ├── indicators.py          # ema, rsi, etc. (pure functions)
│   │       ├── execution.py           # ExecutionEngine (event loop over candles)
│   │       └── metrics.py             # MetricsEngine (sharpe, drawdown, ...)
│   │
│   ├── report_service/
│   │   ├── __init__.py
│   │   ├── interface.py
│   │   ├── service.py                 # ReportService
│   │   ├── repository.py
│   │   ├── repository_pg.py
│   │   └── models.py                  # Report, ReportSection
│   │
│   ├── ai_service/
│   │   ├── __init__.py
│   │   ├── interface.py               # AiServiceProtocol
│   │   ├── service.py                 # AiService (prompt -> DSL, analysis)
│   │   ├── prompts.py                 # system prompts + few-shot
│   │   └── client.py                  # OpenAI SDK wrapper
│   │
│   ├── mcp_service/
│   │   ├── __init__.py
│   │   ├── server.py                  # FastMCP app, tool registration
│   │   ├── api_client.py              # thin HTTP client to FastAPI
│   │   └── tools/
│   │       ├── create_strategy.py
│   │       ├── backtest_strategy.py
│   │       ├── analyze_strategy.py
│   │       ├── generate_report.py
│   │       └── market_data.py
│   │
│   ├── migrations/
│   │   ├── postgres/                  # Alembic or raw SQL
│   │   │   ├── 0001_init.sql
│   │   │   └── ...
│   │   └── clickhouse/
│   │       ├── 0001_candles.sql
│   │       ├── 0002_trades.sql
│   │       └── 0003_equity_curve.sql
│   │
│   └── tests/
│       ├── unit/                      # services with fakes
│       ├── integration/               # repos against test DBs
│       └── e2e/                       # API contract tests
│
└── frontend/
    ├── package.json
    ├── next.config.ts
    ├── tailwind.config.ts
    ├── tsconfig.json
    ├── components.json                # shadcn/ui config
    └── src/
        ├── app/
        │   ├── layout.tsx
        │   ├── (auth)/                # mock auth provider boundary
        │   ├── dashboard/page.tsx
        │   ├── strategies/page.tsx
        │   ├── strategies/[id]/page.tsx
        │   ├── backtests/page.tsx
        │   ├── backtests/[id]/page.tsx
        │   ├── reports/page.tsx
        │   ├── reports/[id]/page.tsx
        │   └── chat/page.tsx          # AI strategy generation
        ├── components/
        │   ├── ui/                    # shadcn/ui primitives
        │   ├── charts/                # equity curve, candles
        │   ├── strategy/              # DSL editor / viewer
        │   └── layout/                # nav, shell
        ├── lib/
        │   ├── api.ts                 # typed fetch wrapper
        │   ├── query-client.ts        # TanStack Query setup
        │   └── auth.ts                # mock auth
        ├── hooks/                     # useStrategies, useBacktest, ...
        └── types/                     # generated from OpenAPI / hand-written
```

## Conventions

- **One responsibility per file.** `service.py` never contains SQL; `repository_pg.py`
  never contains business rules.
- **`interface.py` is the contract.** Other services import from a sibling's
  `interface.py` only — never its `service.py` or repository.
- **`shared/` carries no business logic** — only config, errors, types, and DB factories.
- **Providers and repositories are swappable** by adding a new file implementing the
  interface and binding it in `api/dependencies.py`.

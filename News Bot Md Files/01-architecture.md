# 01 — Architecture

## 1. Principles

1. **Modular, never monolithic.** Each capability is a Python package with a public
   interface and a private implementation. No service reaches into another service's
   internals — only across its declared interface.
2. **Dependency Inversion.** Services depend on abstractions (`Protocol`/`ABC`), not on
   concrete classes. The API layer is the only place concretes are bound to interfaces.
3. **Repository pattern.** All persistence is hidden behind repository interfaces.
   Swapping PostgreSQL → another store touches only the repository implementation.
4. **Service layer pattern.** Business logic lives in service classes, not in route
   handlers and not in repositories. Routes are thin; repositories are dumb.
5. **Thin clients.** The MCP server and the frontend never duplicate business logic.
   They call the REST API.
6. **DSL, not code.** Strategies are declarative JSON compiled to an execution graph.
   The platform never generates or executes arbitrary Python.

---

## 2. Service catalog

| Service | Responsibility | Owns data in |
|---------|----------------|--------------|
| `api` | HTTP gateway, composition root, DI wiring, auth (mock), request validation | — |
| `strategy_service` | Strategy CRUD, DSL validation, versioning | PostgreSQL |
| `market_data_service` | Candle retrieval behind a provider abstraction; caching | ClickHouse + Redis |
| `backtest_service` | Orchestrates DSL → compiler → execution → metrics; persists runs | PostgreSQL + ClickHouse |
| `report_service` | Assembles research reports from backtest results + AI commentary | PostgreSQL |
| `ai_service` | Prompt → validated DSL; strategy analysis text | — (calls OpenAI) |
| `mcp_service` | FastMCP tools mapping to backend API endpoints | — |

> Note: `backtest_service` consumes `strategy_service`, `market_data_service`, and the
> DSL compiler. It does **not** import their internals — it depends on their interfaces,
> injected at construction.

---

## 3. Layered view (per service)

```
┌─────────────────────────────────────────┐
│ Interface (Protocol / ABC)               │  ← what other services depend on
├─────────────────────────────────────────┤
│ Service layer (business logic)           │  ← orchestration, rules, validation
├─────────────────────────────────────────┤
│ Repository interface                     │  ← persistence abstraction
├─────────────────────────────────────────┤
│ Repository implementation (PG/CH/Redis)  │  ← SQL / driver code only
└─────────────────────────────────────────┘
```

A route handler in `api` does only: parse request → call a service interface → map result to response schema. No SQL, no rules.

---

## 4. C4 — Context

```
        ┌──────────────────────────────────────────────┐
        │                  Researcher                    │
        └───────────────┬───────────────┬───────────────┘
                        │ browser       │ AI client (Claude / IDE)
                        ▼               ▼
                ┌──────────────┐  ┌──────────────┐
                │  Next.js UI  │  │  MCP Server  │
                └──────┬───────┘  └──────┬───────┘
                       │  REST           │ REST
                       └────────┬────────┘
                                ▼
                        ┌──────────────┐        ┌────────────┐
                        │  FastAPI API │───────▶│  OpenAI    │
                        └──────┬───────┘        └────────────┘
                               │
              ┌────────────────┼────────────────┐
              ▼                ▼                 ▼
        ┌──────────┐    ┌────────────┐    ┌──────────┐
        │PostgreSQL│    │ ClickHouse │    │  Redis   │
        └──────────┘    └────────────┘    └──────────┘
```

## 5. C4 — Container / data ownership

| Store | Holds | Why |
|-------|-------|-----|
| PostgreSQL | strategies, strategy_versions, backtests (metadata + metrics), reports, users (mock) | relational, transactional, low volume |
| ClickHouse | candles, trades, equity_curve_points | append-heavy time-series, analytical scans |
| Redis | backtest job status, market-data response cache | ephemeral, fast |

---

## 6. Dependency injection wiring (composition root)

The `api` package builds a container at startup. Pseudocode:

```python
# api/dependencies.py  (composition root)
def build_container(settings: Settings) -> Container:
    # repositories (concrete) bound to interfaces
    strategy_repo: StrategyRepository = PgStrategyRepository(pg_pool)
    candle_repo:   CandleRepository   = ClickHouseCandleRepository(ch_client)
    backtest_repo: BacktestRepository = PgBacktestRepository(pg_pool)
    report_repo:   ReportRepository   = PgReportRepository(pg_pool)
    cache:         Cache              = RedisCache(redis)

    # market data provider (mock for MVP, swappable)
    provider: MarketDataProvider = MockMarketDataProvider()

    # services depend on INTERFACES only
    market_data = MarketDataService(provider=provider, repo=candle_repo, cache=cache)
    strategy    = StrategyService(repo=strategy_repo, validator=DslValidator())
    ai          = AiService(openai_client, validator=DslValidator())
    backtest    = BacktestService(
        strategies=strategy,
        market_data=market_data,
        compiler=DslCompiler(),
        engine=ExecutionEngine(),
        metrics=MetricsEngine(),
        repo=backtest_repo,
    )
    report      = ReportService(backtests=backtest, ai=ai, repo=report_repo)
    return Container(strategy, market_data, backtest, report, ai)
```

FastAPI routes receive services through `Depends(get_strategy_service)` etc. Tests
inject fakes through the same seams.

---

## 7. Request lifecycle (backtest example)

```
POST /backtests
   → api route validates BacktestRequest (Pydantic)
   → BacktestService.run(strategy_id, params)
        → StrategyService.get(strategy_id)          # fetch DSL
        → DslCompiler.compile(dsl)                   # → ExecutionGraph
        → MarketDataService.get_candles(symbol, tf)  # ClickHouse/cache
        → ExecutionEngine.run(graph, candles)        # → list[Trade], equity curve
        → MetricsEngine.compute(trades, equity)      # → Metrics
        → BacktestRepository.save(run, trades, curve)
   → returns BacktestResult (metadata + metrics + ids)
```

Long runs can be dispatched to a background task with status tracked in Redis; the MVP
runs synchronously for small windows and exposes a status field for forward compatibility.

---

## 8. Error & validation strategy

- **Input validation:** Pydantic v2 models at the API boundary.
- **DSL validation:** a dedicated `DslValidator` (schema + semantic checks) reused by
  `strategy_service`, `ai_service`, and the compiler. Single source of truth.
- **Domain errors:** typed exceptions (`StrategyNotFound`, `InvalidDsl`, `CompileError`)
  mapped to HTTP codes in a central exception handler in `api`.
- **AI output:** never trusted — always passed through `DslValidator` before persistence.

---

## 9. Scaling path (post-MVP, designed-for not built)

| Future capability | Where it slots in |
|-------------------|-------------------|
| Paper / live trading | new `execution_service` behind a `Broker` interface; reuses DSL + compiler |
| Walk-forward analysis | orchestrator over `backtest_service` with windowed data splits |
| Monte Carlo | wraps `MetricsEngine` with resampling over trade sequences |
| Optimization | parameter-sweep orchestrator producing many backtests; results to ClickHouse |
| Real providers (OANDA/Binance/Polygon) | new `MarketDataProvider` implementations only |
| AI research agents | agents call existing MCP tools; no new business logic |

Every one of these is additive because of the interface boundaries defined here.

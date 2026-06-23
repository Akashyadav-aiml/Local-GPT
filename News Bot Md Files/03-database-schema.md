# 03 — Database Schema

Two stores, split by access pattern:

- **PostgreSQL** — relational, transactional, low-volume entities.
- **ClickHouse** — append-heavy analytical time-series (candles, trades, equity points).

---

## PostgreSQL

### `users` (mock auth)

```sql
CREATE TABLE users (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email       TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Seeded with a single demo user; no real auth in the MVP.
```

### `strategies`

```sql
CREATE TABLE strategies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id        UUID NOT NULL REFERENCES users(id),
    name            TEXT NOT NULL,
    description     TEXT,
    current_version INT  NOT NULL DEFAULT 1,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_strategies_owner ON strategies(owner_id);
```

### `strategy_versions`

Versioned DSL. The DSL itself is stored as validated JSON (`jsonb`).

```sql
CREATE TABLE strategy_versions (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    strategy_id  UUID NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
    version      INT  NOT NULL,
    dsl          JSONB NOT NULL,           -- the JSON DSL (validated before insert)
    source       TEXT NOT NULL DEFAULT 'manual',  -- 'manual' | 'ai'
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (strategy_id, version)
);
CREATE INDEX idx_versions_strategy ON strategy_versions(strategy_id);
```

### `backtests`

Run metadata + computed metrics. Trades and equity curve go to ClickHouse and are
referenced by `id`.

```sql
CREATE TABLE backtests (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    strategy_id         UUID NOT NULL REFERENCES strategies(id),
    strategy_version    INT  NOT NULL,
    symbol              TEXT NOT NULL,
    timeframe           TEXT NOT NULL,        -- '1m','5m','1h','1d'
    start_date          DATE NOT NULL,
    end_date            DATE NOT NULL,
    initial_capital     NUMERIC(18,2) NOT NULL DEFAULT 100000,
    status              TEXT NOT NULL DEFAULT 'queued', -- queued|running|done|error
    -- metrics (nullable until done)
    total_return        NUMERIC(10,4),
    win_rate            NUMERIC(6,4),
    sharpe_ratio        NUMERIC(8,4),
    max_drawdown        NUMERIC(8,4),
    profit_factor       NUMERIC(10,4),
    trade_count         INT,
    error_message       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at        TIMESTAMPTZ
);
CREATE INDEX idx_backtests_strategy ON backtests(strategy_id);
CREATE INDEX idx_backtests_status   ON backtests(status);
```

### `reports`

```sql
CREATE TABLE reports (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    backtest_id  UUID NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    summary      TEXT,                     -- AI-generated narrative
    sections     JSONB NOT NULL DEFAULT '[]', -- [{heading, body, kind}]
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_reports_backtest ON reports(backtest_id);
```

---

## ClickHouse

### `candles`

```sql
CREATE TABLE candles (
    symbol     LowCardinality(String),
    timeframe  LowCardinality(String),
    time       DateTime64(3, 'UTC'),
    open       Float64,
    high       Float64,
    low        Float64,
    close      Float64,
    volume     Float64
)
ENGINE = ReplacingMergeTree
ORDER BY (symbol, timeframe, time);
```

> Matches the required storage shape: `symbol, time, open, high, low, close, volume`.
> `ReplacingMergeTree` deduplicates re-ingested bars by the sort key.

### `trades`

One row per closed trade produced by a backtest.

```sql
CREATE TABLE trades (
    backtest_id   UUID,
    trade_index   UInt32,
    symbol        LowCardinality(String),
    side          Enum8('long' = 1, 'short' = 2),
    entry_time    DateTime64(3, 'UTC'),
    entry_price   Float64,
    exit_time     DateTime64(3, 'UTC'),
    exit_price    Float64,
    quantity      Float64,
    pnl           Float64,
    pnl_pct       Float64,
    bars_held     UInt32
)
ENGINE = MergeTree
ORDER BY (backtest_id, trade_index);
```

### `equity_curve`

One row per bar of the equity curve.

```sql
CREATE TABLE equity_curve (
    backtest_id  UUID,
    time         DateTime64(3, 'UTC'),
    equity       Float64,
    drawdown     Float64
)
ENGINE = MergeTree
ORDER BY (backtest_id, time);
```

---

## Migration strategy

- **PostgreSQL:** plain SQL files under `migrations/postgres/`, applied on startup by the
  API container (or Alembic if you prefer revisions). Idempotent `IF NOT EXISTS` guards.
- **ClickHouse:** SQL files under `migrations/clickhouse/`, applied by a one-shot init
  container before the API starts.
- Migrations run automatically in `docker compose up` via an `init` service; see
  [docs/10-docker-compose.md](10-docker-compose.md).

## Data ownership recap

| Entity | Store | Repository |
|--------|-------|------------|
| strategies, strategy_versions | PostgreSQL | `PgStrategyRepository` |
| backtests (meta + metrics) | PostgreSQL | `PgBacktestRepository` |
| reports | PostgreSQL | `PgReportRepository` |
| candles | ClickHouse | `ClickHouseCandleRepository` |
| trades, equity_curve | ClickHouse | `ClickHouseBacktestRepository` |

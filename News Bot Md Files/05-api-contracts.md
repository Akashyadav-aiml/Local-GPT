# 05 — API Contracts

Base URL: `http://localhost:8000`. All payloads JSON. Mock auth via
`Authorization: Bearer demo` (see [docs/09-frontend.md](09-frontend.md)).

Conventions:
- Errors: `{ "error": { "code": "INVALID_DSL", "message": "...", "details": [...] } }`
- Timestamps ISO-8601 UTC. IDs are UUIDs.
- Validation errors return HTTP 422 with `details: [{field, message}]`.

---

## Strategies — `/strategies`

### `POST /strategies`
Create a strategy (validates DSL first).

Request:
```json
{
  "name": "EMA Trend",
  "description": "Simple EMA crossover",
  "dsl": { "entry": { "indicator": "ema_cross", "fast": 20, "slow": 50 },
           "exit":  { "indicator": "ema_cross_reverse" } }
}
```
Response `201`:
```json
{ "id": "uuid", "name": "EMA Trend", "current_version": 1, "created_at": "..." }
```

### `GET /strategies`
List. Query: `?limit=&offset=`. Response: `{ "items": [StrategySummary], "total": n }`.

### `GET /strategies/{id}`
Response `200`:
```json
{ "id": "uuid", "name": "...", "description": "...", "current_version": 2,
  "dsl": { ... }, "created_at": "...", "updated_at": "..." }
```

### `PUT /strategies/{id}`
Updates name/description and/or DSL. A new DSL creates a new `strategy_version`
(increments `current_version`). Validates DSL.

### `GET /strategies/{id}/versions`
Response: `{ "items": [{ "version": 1, "source": "ai", "created_at": "..." }] }`.

### `DELETE /strategies/{id}` → `204`.

---

## Market Data — `/market-data`

### `GET /market-data/candles`
Query params:

| param | type | required | example |
|-------|------|----------|---------|
| `symbol` | string | yes | `EURUSD` |
| `timeframe` | enum | yes | `1h` |
| `start` | date-time | yes | `2024-01-01T00:00:00Z` |
| `end` | date-time | yes | `2024-03-01T00:00:00Z` |
| `limit` | int | no | `5000` |

Response `200`:
```json
{
  "symbol": "EURUSD",
  "timeframe": "1h",
  "candles": [
    { "time": "2024-01-01T00:00:00Z", "open": 1.104, "high": 1.106,
      "low": 1.103, "close": 1.105, "volume": 1532.0 }
  ]
}
```
Backed by `MarketDataService` (cache-aside via Redis; data from the mock provider →
ClickHouse). Provider is swappable; contract is stable.

---

## Backtests — `/backtests`

### `POST /backtests`
Request:
```json
{
  "strategy_id": "uuid",
  "symbol": "EURUSD",
  "timeframe": "1h",
  "start": "2024-01-01T00:00:00Z",
  "end": "2024-06-01T00:00:00Z",
  "initial_capital": 100000
}
```
Response `202`:
```json
{ "id": "uuid", "status": "running" }
```
(Small windows may complete synchronously and return `status: "done"`.)

### `GET /backtests/{id}`
Response `200`:
```json
{
  "id": "uuid",
  "strategy_id": "uuid",
  "status": "done",
  "metrics": {
    "total_return": 0.182,
    "win_rate": 0.54,
    "sharpe_ratio": 1.31,
    "max_drawdown": -0.094,
    "profit_factor": 1.62,
    "trade_count": 48
  },
  "created_at": "...",
  "completed_at": "..."
}
```

### `GET /backtests/{id}/trades`
Response: `{ "items": [Trade], "total": n }` (from ClickHouse `trades`).

### `GET /backtests/{id}/equity-curve`
Response:
```json
{ "points": [ { "time": "...", "equity": 101820.0, "drawdown": -0.012 } ] }
```

### `GET /backtests` — list with `?strategy_id=&status=&limit=&offset=`.

---

## Reports — `/reports`

### `POST /reports`
Request: `{ "backtest_id": "uuid", "title": "EMA Trend — H1 review" }`.
Generates AI narrative + structured sections from the backtest. Response `201`:
```json
{ "id": "uuid", "backtest_id": "uuid", "title": "...", "created_at": "..." }
```

### `GET /reports/{id}`
```json
{
  "id": "uuid",
  "backtest_id": "uuid",
  "title": "...",
  "summary": "Trend-following EMA crossover delivered ...",
  "sections": [
    { "heading": "Performance", "kind": "metrics", "body": "..." },
    { "heading": "Risk", "kind": "text", "body": "..." }
  ],
  "created_at": "..."
}
```

### `GET /reports` — list, `?backtest_id=`.

---

## AI — `/ai`

### `POST /ai/generate-strategy`
Prompt → **validated DSL** (never code).

Request:
```json
{ "prompt": "Create a trend-following strategy for EURUSD",
  "symbol": "EURUSD", "timeframe": "1h" }
```
Response `200`:
```json
{
  "dsl": { "version": "1.0",
           "meta": { "name": "EURUSD Trend Follower", "symbol": "EURUSD", "timeframe": "1h" },
           "entry": { "indicator": "ema_cross", "fast": 20, "slow": 50 },
           "exit":  { "indicator": "ema_cross_reverse" },
           "risk":  { "position_size_pct": 100 } },
  "explanation": "A 20/50 EMA crossover captures medium-term trends ..."
}
```
If the model's output fails validation, the service repairs/regenerates up to N times and
only returns DSL that passes `DslValidator`. See [docs/07-ai-service.md](07-ai-service.md).

### `POST /ai/analyze-strategy`
Request: `{ "strategy_id": "uuid" }` or `{ "dsl": {...} }`.
Response: `{ "analysis": "This strategy is trend-following; expect whipsaws in ranges ..." }`.

---

## Status codes summary

| Code | Meaning |
|------|---------|
| 200 | OK |
| 201 | Created |
| 202 | Accepted (async backtest) |
| 204 | No content (delete) |
| 404 | `STRATEGY_NOT_FOUND` / `BACKTEST_NOT_FOUND` |
| 422 | `INVALID_DSL` / validation errors |
| 502 | `AI_PROVIDER_ERROR` |

# 11 — Local Development

## Prerequisites

- Docker + Docker Compose
- (Optional, for running services outside containers) Python 3.13, Node 20+, `uv` or Poetry
- An OpenAI API key (optional — only needed for AI endpoints)

---

## 1. One-command start (recommended)

```bash
cp .env.example .env          # set OPENAI_API_KEY if you want AI features
docker compose up --build
```

Wait for healthchecks and the `migrate` step to complete. Then:

| Surface | URL |
|---------|-----|
| Frontend | http://localhost:3000 |
| API (OpenAPI docs) | http://localhost:8000/docs |
| API health | http://localhost:8000/health |
| MCP server | http://localhost:8080 |
| ClickHouse HTTP | http://localhost:8123 |

---

## 2. `.env.example`

```dotenv
# Backend
DATABASE_URL=postgresql://trader:trader@postgres:5432/trader
CLICKHOUSE_URL=http://clickhouse:8123
REDIS_URL=redis://redis:6379/0

# AI (optional)
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o-mini

# MCP
API_BASE_URL=http://api:8000
API_AUTH_TOKEN=demo
MCP_TRANSPORT=http

# Frontend
NEXT_PUBLIC_API_BASE_URL=http://localhost:8000
```

---

## 3. Seeding data

The `migrate` step creates schemas and seeds:
- one demo user,
- the mock market-data provider can synthesize candles on demand, so no candle seed is
  required (candles are generated and cached on first request per symbol/timeframe/range).

To pre-warm candles for a symbol:

```bash
curl "http://localhost:8000/market-data/candles?symbol=EURUSD&timeframe=1h&start=2024-01-01T00:00:00Z&end=2024-03-01T00:00:00Z"
```

---

## 4. Smoke test (end-to-end)

```bash
# 1. create a strategy
curl -s -X POST http://localhost:8000/strategies \
  -H 'Authorization: Bearer demo' -H 'Content-Type: application/json' \
  -d '{"name":"EMA Trend","dsl":{"entry":{"indicator":"ema_cross","fast":20,"slow":50},"exit":{"indicator":"ema_cross_reverse"}}}'

# 2. run a backtest (use the returned strategy id)
curl -s -X POST http://localhost:8000/backtests \
  -H 'Authorization: Bearer demo' -H 'Content-Type: application/json' \
  -d '{"strategy_id":"<ID>","symbol":"EURUSD","timeframe":"1h","start":"2024-01-01T00:00:00Z","end":"2024-06-01T00:00:00Z"}'

# 3. fetch metrics
curl -s http://localhost:8000/backtests/<BACKTEST_ID> -H 'Authorization: Bearer demo'

# 4. generate a report
curl -s -X POST http://localhost:8000/reports \
  -H 'Authorization: Bearer demo' -H 'Content-Type: application/json' \
  -d '{"backtest_id":"<BACKTEST_ID>","title":"EMA Trend review"}'
```

---

## 5. Running services individually (without Docker)

Backend:
```bash
cd backend
uv sync                      # or: poetry install
# start infra via compose (DBs only)
docker compose up postgres clickhouse redis -d
python -m shared.migrate
uvicorn api.main:app --reload --port 8000
python -m mcp_service.server          # separate terminal
```

Frontend:
```bash
cd frontend
npm install
npm run dev                  # http://localhost:3000
```

---

## 6. Tests

```bash
cd backend
pytest tests/unit            # fast, no DB
pytest tests/integration     # needs postgres/clickhouse up
pytest tests/e2e             # needs api running
```

---

## 7. Common Make targets

```makefile
make up         # docker compose up --build
make down       # docker compose down -v
make migrate    # run migrations
make seed       # seed demo data
make test       # backend unit tests
make fmt        # format (ruff/black + prettier)
```

---

## 8. Troubleshooting

| Symptom | Fix |
|---------|-----|
| API exits at boot | check `migrate` completed; verify `DATABASE_URL`/`CLICKHOUSE_URL` |
| AI endpoints 502 | `OPENAI_API_KEY` missing/invalid — set it in `.env` |
| Empty candles | ensure symbol/timeframe/range valid; mock provider generates on request |
| Network blocked on build | corporate proxy — allow npm/pypi registries |
| Port already in use | change host port mappings in `docker-compose.yml` |

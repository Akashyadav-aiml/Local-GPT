# 10 — Docker Compose

Container topology for local development. One command brings up the full stack.

```
┌─────────┐   ┌──────┐   ┌──────────────┐   ┌────────┐
│ frontend│──▶│ api  │──▶│  postgres    │   │ redis  │
│ :3000   │   │:8000 │   │  :5432       │◀──│ :6379  │
└─────────┘   │      │──▶│  clickhouse  │   └────────┘
              │      │   │  :8123/:9000 │
┌─────────┐   │      │   └──────────────┘
│  mcp    │──▶│      │
│ :8080   │   └──────┘
└─────────┘
       ▲
   init (migrations) runs once before api
```

---

## Services

| Service | Image / build | Ports | Depends on |
|---------|---------------|-------|------------|
| `postgres` | `postgres:16` | 5432 | — |
| `clickhouse` | `clickhouse/clickhouse-server:24` | 8123, 9000 | — |
| `redis` | `redis:7` | 6379 | — |
| `migrate` | build `backend/` | — | postgres, clickhouse (healthy) |
| `api` | build `backend/` (uvicorn) | 8000 | migrate, redis |
| `mcp` | build `backend/` (fastmcp) | 8080 | api |
| `frontend` | build `frontend/` (next) | 3000 | api |

---

## `docker-compose.yml` (reference)

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: trader
      POSTGRES_PASSWORD: trader
      POSTGRES_DB: trader
    ports: ["5432:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U trader"]
      interval: 5s
      retries: 10

  clickhouse:
    image: clickhouse/clickhouse-server:24
    ports: ["8123:8123", "9000:9000"]
    volumes: ["chdata:/var/lib/clickhouse"]
    healthcheck:
      test: ["CMD", "wget", "--spider", "-q", "localhost:8123/ping"]
      interval: 5s
      retries: 10

  redis:
    image: redis:7
    ports: ["6379:6379"]

  migrate:
    build: ./backend
    command: python -m shared.migrate
    environment:
      DATABASE_URL: postgresql://trader:trader@postgres:5432/trader
      CLICKHOUSE_URL: http://clickhouse:8123
    depends_on:
      postgres: { condition: service_healthy }
      clickhouse: { condition: service_healthy }

  api:
    build: ./backend
    command: uvicorn api.main:app --host 0.0.0.0 --port 8000
    environment:
      DATABASE_URL: postgresql://trader:trader@postgres:5432/trader
      CLICKHOUSE_URL: http://clickhouse:8123
      REDIS_URL: redis://redis:6379/0
      OPENAI_API_KEY: ${OPENAI_API_KEY}
    ports: ["8000:8000"]
    depends_on:
      migrate: { condition: service_completed_successfully }
      redis: { condition: service_started }

  mcp:
    build: ./backend
    command: python -m mcp_service.server
    environment:
      API_BASE_URL: http://api:8000
      API_AUTH_TOKEN: demo
      MCP_TRANSPORT: http
    ports: ["8080:8080"]
    depends_on:
      api: { condition: service_started }

  frontend:
    build: ./frontend
    environment:
      NEXT_PUBLIC_API_BASE_URL: http://localhost:8000
    ports: ["3000:3000"]
    depends_on:
      api: { condition: service_started }

volumes:
  pgdata:
  chdata:
```

---

## Notes

- **Single backend image** built once and reused by `migrate`, `api`, and `mcp` (different
  commands). Keeps the image graph small.
- **Migrations as a one-shot** `migrate` service gate the `api` start via
  `service_completed_successfully`.
- **Healthchecks** ensure DBs are ready before migrations and API boot.
- `OPENAI_API_KEY` comes from `.env`; without it, AI endpoints return `AI_PROVIDER_ERROR`
  but the rest of the platform works (mock market data, manual strategies, backtests).

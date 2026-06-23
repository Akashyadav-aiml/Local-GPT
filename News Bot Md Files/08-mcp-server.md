# 08 — MCP Server

A **FastMCP** server exposing the platform to AI clients (Claude, IDEs). Tools are **thin
clients** over the FastAPI backend. They contain **no business logic** — they validate
inputs, call an HTTP endpoint, and return the result.

---

## 1. Topology

```
AI client ──MCP──▶ mcp_service (FastMCP) ──HTTP──▶ FastAPI API ──▶ services
```

`mcp_service/api_client.py` is a small typed HTTP client pointed at `API_BASE_URL`. Every
tool delegates to it. If the API changes, only the client/contract changes — logic stays
in the backend.

---

## 2. Tools

| Tool | Calls | Purpose |
|------|-------|---------|
| `create_strategy` | `POST /strategies` | Persist a strategy from a provided DSL (validated server-side) |
| `backtest_strategy` | `POST /backtests` then poll `GET /backtests/{id}` | Run a backtest and return metrics |
| `analyze_strategy` | `POST /ai/analyze-strategy` | Qualitative analysis of a strategy/DSL |
| `generate_report` | `POST /reports` | Create a research report from a backtest |
| `market_data` | `GET /market-data/candles` | Fetch historical candles |

> The brief lists `create_strategy`, `backtest_strategy`, `analyze_strategy`,
> `generate_report`, `market_data`. AI **DSL generation** is reachable via the API's
> `/ai/generate-strategy`; an optional `generate_strategy` MCP tool can wrap it the same
> thin way if desired.

---

## 3. Tool definitions (shape)

Each tool lives in its own file under `mcp_service/tools/`:

```python
# mcp_service/tools/backtest_strategy.py
from mcp_service.server import mcp
from mcp_service.api_client import api

@mcp.tool()
async def backtest_strategy(
    strategy_id: str,
    symbol: str,
    timeframe: str,
    start: str,
    end: str,
    initial_capital: float = 100_000,
) -> dict:
    """Run a backtest for a stored strategy and return performance metrics."""
    created = await api.post("/backtests", json={
        "strategy_id": strategy_id, "symbol": symbol, "timeframe": timeframe,
        "start": start, "end": end, "initial_capital": initial_capital,
    })
    result = await api.poll(f"/backtests/{created['id']}", until=lambda r: r["status"] in {"done","error"})
    return result
```

```python
# mcp_service/tools/market_data.py
@mcp.tool()
async def market_data(symbol: str, timeframe: str, start: str, end: str, limit: int = 5000) -> dict:
    """Fetch historical OHLCV candles."""
    return await api.get("/market-data/candles", params={
        "symbol": symbol, "timeframe": timeframe, "start": start, "end": end, "limit": limit,
    })
```

`create_strategy`, `analyze_strategy`, `generate_report` follow the same one-call pattern.

---

## 4. Server bootstrap (`mcp_service/server.py`)

```python
from fastmcp import FastMCP
mcp = FastMCP("trader-research")

# import side-effect registers tools
from mcp_service.tools import (
    create_strategy, backtest_strategy, analyze_strategy, generate_report, market_data,
)

if __name__ == "__main__":
    mcp.run()  # stdio or HTTP transport per config
```

---

## 5. Configuration

| Env | Meaning |
|-----|---------|
| `API_BASE_URL` | base URL of the FastAPI service (e.g. `http://api:8000`) |
| `API_AUTH_TOKEN` | mock bearer token forwarded on every call |
| `MCP_TRANSPORT` | `stdio` (default) or `http` |

---

## 6. Rules

- **No duplicated logic.** Tools never compute metrics, validate DSL, or touch a database
  directly. The backend owns all of that.
- **Stable contracts.** Tools depend only on the documented API contracts
  ([docs/05-api-contracts.md](05-api-contracts.md)).
- **Errors pass through.** API error bodies are surfaced to the AI client unchanged so it
  can react (e.g. fix invalid DSL and retry).

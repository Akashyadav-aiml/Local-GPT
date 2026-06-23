# 06 — Backtest Engine

Pipeline:

```
Strategy DSL → DslCompiler → ExecutionGraph → ExecutionEngine → (Trades, EquityCurve) → MetricsEngine → Metrics
```

Each stage is a separate module under `backtest_service/engine/` and is independently
unit-testable. No stage generates or runs arbitrary Python.

---

## 1. Compiler (`engine/compiler.py`)

Input: validated DSL. Output: `ExecutionGraph` (see [docs/04-strategy-dsl.md](04-strategy-dsl.md) §6).

Responsibilities:
- resolve indicator clauses to `IndicatorNode`s, deduplicating identical computations;
- lower `all`/`any`/`not` compositions to boolean `SignalNode`s;
- resolve parameter inheritance (`ema_cross_reverse` ← entry params);
- topologically order nodes by data dependency.

The compiler is pure: `compile(dsl) -> graph`, no I/O.

---

## 2. Execution graph (`engine/graph.py`)

Typed node structures (dataclasses / Pydantic), e.g.:

```python
class SeriesRef:    field: Literal["open","high","low","close","volume"]
class IndicatorNode: id: str; kind: str; params: dict; inputs: list[str]
class SignalNode:   id: str; op: Literal["cross_above","cross_below","gt","lt","and","or","not"]; inputs: list[str]
class ExecutionGraph:
    nodes: list[IndicatorNode | SignalNode]
    entry: str   # id of entry signal node
    exit:  str   # id of exit signal node
```

---

## 3. Indicators (`engine/indicators.py`)

Pure functions over numeric arrays (NumPy/pandas), one per indicator kind:

```python
def ema(close: NDArray, period: int) -> NDArray: ...
def sma(close: NDArray, period: int) -> NDArray: ...
def rsi(close: NDArray, period: int) -> NDArray: ...
def cross_above(a: NDArray, b: NDArray) -> NDArray[bool]: ...
def cross_below(a: NDArray, b: NDArray) -> NDArray[bool]: ...
```

Adding an indicator = add a pure function + a registry entry. Nothing else changes.

---

## 4. Execution engine (`engine/execution.py`)

Event loop over candles producing trades and an equity curve.

```
ExecutionEngine.run(graph, candles, initial_capital) -> (trades, equity_points)
```

Algorithm (long-only MVP; short support is a flag for later):

1. Precompute all indicator series from the graph (vectorized).
2. Evaluate `entry` and `exit` boolean series from the signal nodes.
3. Walk bars chronologically maintaining position state:
   - **flat** + entry true → open position at next bar open (avoids look-ahead);
   - **in position** + exit true (or stop/take hit) → close at next bar open;
   - record a `Trade` on close (entry/exit time & price, qty, pnl, pnl_pct, bars_held).
4. Mark-to-market equity each bar → `EquityPoint(time, equity, drawdown)`.

Look-ahead protection: signals computed on bar *t* act on bar *t+1*'s open.

Risk handling: `risk.stop_loss_pct` / `take_profit_pct` checked intrabar against
high/low; `position_size_pct` sizes the position from current equity.

---

## 5. Metrics engine (`engine/metrics.py`)

Input: trades + equity curve + initial capital. Output: the required metrics.

| Metric | Definition |
|--------|------------|
| `total_return` | `(final_equity - initial) / initial` |
| `win_rate` | winning trades / total trades |
| `sharpe_ratio` | `mean(returns) / std(returns) * sqrt(periods_per_year)` on equity-curve returns |
| `max_drawdown` | min of running `(equity - peak) / peak` |
| `profit_factor` | gross profit / gross loss (abs) |
| `trade_count` | number of closed trades |

All computations are pure functions; annualization factor derived from `timeframe`.

---

## 6. Orchestration (`backtest_service/service.py`)

`BacktestService.run(...)`:

```python
dsl     = self.strategies.get(strategy_id).dsl
graph   = self.compiler.compile(dsl)
candles = await self.market_data.get_candles(symbol, timeframe, start, end)
trades, equity = self.engine.run(graph, candles, initial_capital)
metrics = self.metrics.compute(trades, equity, initial_capital, timeframe)
await self.repo.save(run_meta, metrics, trades, equity)  # PG meta+metrics, CH trades+curve
return BacktestResult(...)
```

Status transitions (`queued → running → done|error`) tracked in PostgreSQL; long jobs use
a background task with progress in Redis (forward-compatible; MVP may run synchronously).

---

## 7. Persistence split

| Output | Store | Repo |
|--------|-------|------|
| run metadata + metrics | PostgreSQL | `PgBacktestRepository` |
| trades | ClickHouse | `ClickHouseBacktestRepository` |
| equity curve | ClickHouse | `ClickHouseBacktestRepository` |

---

## 8. Testability

- **Compiler:** golden-file tests (DSL → expected graph JSON).
- **Indicators:** numeric tests vs known reference values.
- **Engine:** synthetic candle series with hand-computed expected trades.
- **Metrics:** closed-form expected values on tiny fixtures.
- **Service:** fakes for `strategies`/`market_data`/`repo`.

---

## 9. Forward compatibility

- **Walk-forward:** windowed orchestrator calling `run` over rolling train/test splits.
- **Monte Carlo:** resample trade sequence / bootstrap returns, re-run `MetricsEngine`.
- **Optimization:** parameter sweep → many `run` calls → aggregate in ClickHouse.

All reuse the same compiler + engine + metrics, untouched.

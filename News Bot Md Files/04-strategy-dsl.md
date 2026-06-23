# 04 — Strategy DSL

A **declarative JSON contract**. Strategies are never Python. The DSL is validated,
persisted as `jsonb`, and compiled into an **execution graph** that the engine runs.

---

## 1. Design goals

- Declarative and serializable (lives in the DB, travels over HTTP, produced by AI).
- Closed vocabulary — only registered indicators/operators are allowed (`registry.py`).
- Statically validatable — schema + semantics checked before any execution.
- Compilable — deterministically lowers to an execution graph.

---

## 2. Top-level shape

```json
{
  "version": "1.0",
  "meta": { "name": "EMA Trend", "symbol": "EURUSD", "timeframe": "1h" },
  "entry": { "indicator": "ema_cross", "fast": 20, "slow": 50 },
  "exit":  { "indicator": "ema_cross_reverse" },
  "risk":  { "position_size_pct": 100, "stop_loss_pct": null, "take_profit_pct": null }
}
```

The minimal required form (as in the brief) is just `entry` + `exit`:

```json
{
  "entry": { "indicator": "ema_cross", "fast": 20, "slow": 50 },
  "exit":  { "indicator": "ema_cross_reverse" }
}
```

`version`, `meta`, and `risk` are optional with sane defaults supplied by the validator.

---

## 3. Rule grammar

A **rule** is either a single condition (an indicator clause) or a boolean composition.

### Single condition
```json
{ "indicator": "<name>", "<param>": <value>, ... }
```

### Boolean composition
```json
{ "all": [ <rule>, <rule>, ... ] }   // logical AND
{ "any": [ <rule>, <rule>, ... ] }   // logical OR
{ "not": <rule> }                    // negation
```

Compositions nest arbitrarily, enabling multi-signal strategies later without grammar changes.

---

## 4. Indicator registry (MVP)

Defined in `strategy_service/dsl/registry.py`. Each entry declares params, types, and the
boolean signal it emits.

| Indicator | Params | Emits true when |
|-----------|--------|-----------------|
| `ema_cross` | `fast:int`, `slow:int` | fast EMA crosses **above** slow EMA |
| `ema_cross_reverse` | `fast:int?`, `slow:int?` (inherit entry) | fast EMA crosses **below** slow EMA |
| `sma_cross` | `fast:int`, `slow:int` | fast SMA crosses above slow SMA |
| `rsi_threshold` | `period:int`, `level:float`, `direction:'above'|'below'` | RSI crosses the level in `direction` |
| `price_breakout` | `lookback:int`, `direction:'high'|'low'` | close breaks N-bar high/low |

Adding an indicator = add a registry entry + a pure function in `engine/indicators.py`.
The grammar does not change.

---

## 5. Validation (`DslValidator`)

Two-phase, shared by `strategy_service`, `ai_service`, and the compiler:

1. **Schema validation** (Pydantic v2 models in `dsl/schema.py`)
   - top-level keys, types, required `entry`/`exit`.
2. **Semantic validation**
   - indicator exists in registry;
   - all required params present and correctly typed;
   - numeric sanity (e.g. `fast < slow` for crosses; periods > 0);
   - `meta.timeframe` ∈ allowed set; `meta.symbol` non-empty;
   - composition arrays non-empty.

Validation errors are returned as a structured list (`field`, `message`) so the AI loop
and the UI can show precise feedback. Invalid DSL is never persisted or executed.

---

## 6. Compilation to execution graph

`DslCompiler.compile(dsl) -> ExecutionGraph`

The graph is a small typed structure (`engine/graph.py`), not Python source:

```
ExecutionGraph
├── inputs:   [SeriesRef(close), SeriesRef(volume), ...]   # data dependencies
├── nodes:    [IndicatorNode(ema, period=20, id=n1), ... ] # computed series
├── entry:    SignalNode  (boolean expression over nodes)
└── exit:     SignalNode
```

Example (`ema_cross` 20/50 entry):

```
n1 = EMA(close, 20)
n2 = EMA(close, 50)
entry_signal = CROSS_ABOVE(n1, n2)
exit_signal  = CROSS_BELOW(n1, n2)   # from ema_cross_reverse inheriting 20/50
```

The compiler:
1. resolves indicator clauses → `IndicatorNode`s (deduplicating identical computations),
2. lowers compositions (`all`/`any`/`not`) → boolean `SignalNode`s,
3. resolves `ema_cross_reverse` parameter inheritance from the matching entry,
4. returns a graph the `ExecutionEngine` evaluates bar-by-bar.

Because indicators are **pure functions** and the graph is **data**, the engine is
deterministic and testable, and no arbitrary code is generated or executed.

---

## 7. Example: multi-signal strategy

```json
{
  "version": "1.0",
  "meta": { "name": "Trend + Momentum", "symbol": "EURUSD", "timeframe": "1h" },
  "entry": {
    "all": [
      { "indicator": "ema_cross", "fast": 20, "slow": 50 },
      { "indicator": "rsi_threshold", "period": 14, "level": 50, "direction": "above" }
    ]
  },
  "exit": {
    "any": [
      { "indicator": "ema_cross_reverse" },
      { "indicator": "rsi_threshold", "period": 14, "level": 70, "direction": "above" }
    ]
  },
  "risk": { "position_size_pct": 100, "stop_loss_pct": 2.0, "take_profit_pct": 4.0 }
}
```

This compiles to a graph with shared EMA/RSI nodes and composed boolean signals — no
grammar or engine change required.

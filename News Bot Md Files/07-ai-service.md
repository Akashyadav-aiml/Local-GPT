# 07 — AI Service

Turns natural language into **validated DSL** and produces strategy analysis text. It
**never** outputs executable code and never trusts model output without validation.

---

## 1. Responsibilities

| Endpoint | Function |
|----------|----------|
| `POST /ai/generate-strategy` | prompt (+ optional symbol/timeframe) → validated DSL + explanation |
| `POST /ai/analyze-strategy` | strategy/DSL → qualitative analysis text |

---

## 2. Generation flow (prompt → validated DSL)

```
prompt
  → AiService.generate_strategy()
      → build messages (system prompt + few-shot + user prompt)
      → OpenAI structured output (JSON mode / response_format=json_schema)
      → parse JSON
      → DslValidator.validate(dsl)
          ├─ valid   → persist? no (caller decides) → return {dsl, explanation}
          └─ invalid → repair loop (≤ N attempts) feeding errors back to the model
      → if still invalid after N → 422 INVALID_DSL with details
```

Key guardrails:
- The model is constrained to the **DSL JSON schema** (the same Pydantic models as
  `dsl/schema.py`) via structured outputs.
- The **only** acceptable artifact is DSL; the system prompt forbids code.
- Output is validated with the shared `DslValidator` — identical rules to manual creation.
- A bounded **repair loop**: validation errors are returned to the model as feedback to
  regenerate. After N failures, the request fails cleanly rather than persisting junk.

---

## 3. System prompt (shape)

Stored in `ai_service/prompts.py`. Essentials:

- Role: "You translate trading ideas into the platform's JSON Strategy DSL."
- Hard rules:
  - Output **only** JSON conforming to the DSL schema. No prose, no code, no Python.
  - Use only indicators from the provided registry list (injected at runtime).
  - Respect parameter types and `fast < slow` constraints.
  - Choose `symbol`/`timeframe` from the request when provided.
- Few-shot examples: 2–3 prompt→DSL pairs covering trend-following, mean-reversion,
  breakout — each a valid DSL document.
- The live **registry** (indicator names + params) is injected so the model can't invent
  indicators.

The `explanation` field is produced by a **second, separate** call (or a sibling field)
so that the DSL response stays strictly JSON-schema-constrained.

---

## 4. Analysis flow

`analyze_strategy` summarizes a DSL in plain language: classifies the style
(trend/mean-reversion/breakout), notes likely market regimes where it performs or
struggles, and highlights risk parameters. This is descriptive text only — no trade
advice, no code.

---

## 5. Client wrapper (`ai_service/client.py`)

- Wraps the OpenAI SDK; injectable so tests use a fake returning canned JSON.
- Centralizes model name, timeouts, retries, and structured-output config.
- Maps provider failures to `AI_PROVIDER_ERROR` (HTTP 502).

---

## 6. Interfaces

```python
class AiServiceProtocol(Protocol):
    async def generate_strategy(self, prompt: str, symbol: str | None,
                                timeframe: str | None) -> GeneratedStrategy: ...
    async def analyze_strategy(self, dsl: dict) -> str: ...

class GeneratedStrategy(BaseModel):
    dsl: StrategyDsl
    explanation: str
```

`AiService` depends on `OpenAiClient` (interface) and `DslValidator` — both injected by
the composition root.

---

## 7. Safety summary

- No executable code is ever generated or returned.
- All DSL passes the same validator as human-authored strategies.
- Invalid output is repaired or rejected — never persisted.
- The registry is the closed vocabulary; the model cannot introduce new indicators.

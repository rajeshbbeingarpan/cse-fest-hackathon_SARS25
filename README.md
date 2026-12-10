# Night Watch (`cse-fest-hackathon_SARS25`)

Real-time fraud rule engine and HTTP service for the CSE Fest AI Hackathon (SARS25). Requires **Node.js 22+** with zero external npm dependencies.

## Project Structure

- `service/` — HTTP server (`GET /health`, `GET /status`, `POST /decide`), per-session event ordering, idempotency, balance/hold/freeze ledger, and request validation.
- `rule-engine/` — Deterministic fast-path English rule parser, LLM-backed fallback compiler with provenance guards, and rule evaluator. See [rule-engine/DESIGN.md](rule-engine/DESIGN.md) and [rule-engine/HANDOFF.md](rule-engine/HANDOFF.md).
- `source/` — Standalone auth event validation and feature-store module with unit tests.
- `problem_set/` — Organizer problem statement, rule language spec, and Night 0 practice dataset.
- `render.yaml` — Render deployment blueprint.

## Running Locally

```bash
npm start
# or with rule-engine/.env loaded:
npm run dev
```

Default port is `8080` (configurable via `PORT`). See [rule-engine/DESIGN.md](rule-engine/DESIGN.md#5-configuration) for `GEMINI_API_KEY`, `GROQ_API_KEY`, `ANTHROPIC_API_KEY`, and `NW_*` environment variables.

## Running Tests

```bash
# Full offline suite (rule-engine, Night 0 replay, service tests, auth module tests)
npm test

# Rule-engine Night 0 tool
cd rule-engine && npm run night0

# Live LLM compiler test (requires API key in rule-engine/.env)
cd rule-engine && npm run test:llm
```

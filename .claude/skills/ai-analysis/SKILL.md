---
name: ai-analysis
description: The AI Analysis assistant — provider-neutral client (OpenAI-compatible and Anthropic), read-only tools, grounding, the tool-calling loop and its routes. Use when changing anything under src/lib/ai or the AI settings and chat routes.
---

# AI Analysis

Read-only natural-language assistant over the library (`/tools/ai`, `src/lib/ai/`), configured in Settings → AI (`AppSettings.aiEnabled/aiProvider/aiBaseUrl/aiApiKey/aiModel`).

- **Provider-neutral, no SDK**: `provider.ts` is a thin axios client for `openai-compatible` (OpenAI, Ollama, LM Studio, OpenRouter, Groq, vLLM, LocalAI, …) and native `anthropic`. `aiBaseUrl` is admin-set (no SSRF block — local models live on private IPs).
- **Safety model**: the model can call only the fixed read-only tools in `tools.ts` (no mutating tools).
  - Tools declare JSON-Schema `parameters` and each handler checks and clamps its args itself (never model-written SQL).
  - They delegate to `src/lib/media/*` + `executeQuery`, inheriting scoping.
  - `executeQuery` never dedups rows, so `search_media` collapses rows by `dedupKey` itself when dedup is on, and asks `executeQuery(…, { oneCopyPerEpisode })` for show rows (a grouped show has no `dedupKey`).
  - `search_media` excludes Arr/Seerr fields (vacuous-match hazard) and refuses a filter value over `MAX_SEARCH_VALUE_LENGTH` (500).
  - The system prompt treats tool-result text as data.
- **Grounding**: `system-prompt.ts` is built from the field/dimension registries and forbids inventing numbers; scope is the user's library and watch history only.
- **Orchestration**: `analyst.ts` runs a bounded (≤ 6 iterations) tool-calling loop, streaming `status`/`tool` events via `progressStreamResponse`, returning `{ answer, evidence }`.
  - Keep-alive heartbeats come from `progressStreamResponse` itself (shared by every NDJSON route).
  - The chat stream lifetime is `CHAT_MAX_LIFETIME_MS` (`analyst.ts`: every turn to its own timeout + 5 min); the route's literal `maxDuration` must cover it (`tests/integration/ai/chat.test.ts`).
  - Model ids are passed verbatim (dots and `:tag` included). `config.ts` resolves the config.
- **Provider limits** (`provider.ts`):
  - `REQUEST_TIMEOUT_MS` 10 min per turn, `TEST_TIMEOUT_MS` 3 min.
  - `MAX_TOKENS` 8192 with a one-time retry at `FALLBACK_MAX_TOKENS` 4096 when a 400 refuses the size (`postWithTokenCap`, kept for the client's lifetime).
  - Up to `MODEL_ERROR_RETRIES` (2) retries on a 5xx; a final 5xx whose detail is a JSON parse error (Ollama failing on the model's own tool call) gets `MODEL_OUTPUT_PARSE_HINT` appended.
  - `stripThinking` drops inlined `<think>` blocks and everything before a bare `</think>`.
  - `testConnection` sends a real turn with one tool (`TEST_TOOL`) and fails an empty answer.
- **Routes**:
  - `GET/PUT /api/settings/ai`: key masked; PUT skips `MASKED_VALUE`; can't enable without a model.
  - `POST /api/settings/ai/test`: rate-limited.
  - `POST /api/ai/chat`: streaming, `aiRateLimiter`, requires enabled + configured.

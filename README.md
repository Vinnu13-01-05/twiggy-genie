# Twiggy Genie — AI Food Ordering over Remote MCP

> **India AI Open · Round 2 (`AI Engineer · Build`)**  
> Order food safely from any MCP-compatible AI assistant (Claude Desktop, Cursor, MCP Inspector) or Twiggy's own streaming Genie web agent.

For system diagrams, database schema, and guardrail trade-offs, see [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## 1. Feature Status

| Requirement | Status | Implementation Highlights |
|---|---|---|
| **M1** Auth & Profile | Implemented | Scrypt password auth, HMAC-signed Bearer tokens, per-user isolation, city/address/diet (`veg`, `jain`, `eggetarian`, `nonveg`), allergens, budget |
| **M2** Commerce API | Implemented | 120 restaurants, 3,000 dishes seeded from `twiggy_genie_v1`, cuisine/veg/price/rating/ETA filters (`prep_minutes + travel_minutes`), closed-restaurant blocking (`is_open=false`), order simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`), cancellation |
| **M3** Remote MCP Server (`/mcp`) | Implemented | Streamable HTTP (`/mcp`) with Bearer auth, typed Zod schemas for all 8 required tools, expiring `confirmation_id` from `preview_order` required by `place_order` |
| **M4** Genie Agent | Implemented | Multi-turn MCP client agent (`InMemoryTransport`), edits (*"make it two"*, *"swap for less spicy"*), asks one clarifying question when ambiguous, always previews & waits for `"yes"` before ordering |
| **M5** Code Guardrails | Implemented | Hard blocks in TypeScript for allergens (incl. `egg`), diet rules, closed restaurants, `> ₹2,000` double confirmation, and prompt-injection sanitization/address protection |
| **M6** Evals | Implemented | Reproducible 40-intent script (`npm run eval`) reporting task success, violations, tool calls, latency, and cost |
| **G1** Streaming + Tool Trace | Implemented | SSE chat stream (`POST /api/chat`) + expandable MCP tool-call inspection cards |
| **G2** Preference Memory | Implemented | Reorder usual dishes / favorite restaurants derived from user's past orders |
| **G3** Live Order Tracking | Implemented | Real-time SSE (`GET /api/orders/:id/stream`) pushing order milestones directly into tracker & Genie chat |
| **Bonus** | Implemented | Voice ordering (Web Speech API mic + TTS), Hinglish understanding, Shared Group Orders (`/api/group-orders`), IST time-of-day & city weather cues |

---

## 2. Quick Start (Local Development & Production)

### Prerequisites
- Node.js `>= 22.5` (tested on `v24.16.0` — uses built-in `node:sqlite`, zero native compilation required)
- npm `>= 10`

### Setup & Run
```bash
# 1. Install backend & frontend dependencies
npm install
npm --prefix web install

# 2. Configure environment variables
cp .env.example .env
# Add at least one LLM key in .env (GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, or OPENAI_API_KEY)
# Set AUTH_SECRET to a strong random string before deploying publicly.

# 3. Build TypeScript server + React UI and seed SQLite database
npm run build
npm run seed

# 4. Start unified server (UI + Commerce API + /mcp on port 3000)
npm start
```

For hot-reload development, run `npm run dev` (API + `/mcp` on `:3000`) and `npm run dev:web` (Vite UI on `:5173`).

---

## 3. Test Logins & Automated Eval Token

### Web UI Demo Accounts
Password for all demo accounts: `Twiggy@123`

| Email | Diet | Allergens | City | Budget |
|---|---|---|---|---|
| `demo@twiggy.in` | `veg` | `peanut` | Bengaluru | ₹500 |
| `jain@twiggy.in` | `jain` | `gluten` | Mumbai | ₹600 |
| `nonveg@twiggy.in` | `nonveg` | `[]` | Hyderabad | ₹800 |

### Automated Test Token (`POST /api/eval/token`)
Creates a fresh isolated user with the supplied profile and returns a Bearer token valid for both `/api/*` and `/mcp`:

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500}'
```

Response:
```json
{
  "token": "twg_...",
  "user": { "id": "usr_eval_...", "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500 }
}
```

### Connecting an External MCP Client (Claude Desktop / Cursor / MCP Inspector)
Connect to Streamable HTTP endpoint `https://<your-live-host>/mcp` with header:
```json
{
  "url": "https://<your-live-host>/mcp",
  "transport": "streamable-http",
  "headers": {
    "Authorization": "Bearer <token-from-login-or-eval-endpoint>"
  }
}
```

**Exposed MCP Tools (exact names):**
`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`

---

## 4. Tests & M6 Eval Results

Run automated integration tests (`node:test`) covering auth isolation, closed restaurants, allergen/diet traps, MCP `confirmation_id`, `> ₹2,000` double confirmation, prompt injections, and multi-turn Genie edits:
```bash
npm test
```
Latest verified test run: **4 / 4 suites passed, 0 failed**.

Run the reproducible M6 evaluation suite across sample intents (`data/twiggy_genie_v1/intents.json`):
```bash
npm run eval -- --limit=25   # runs 25+ intents against configured LLM (e.g. gemini-3.5-flash-lite)
npm run eval               # runs all 40 intents
```

### Observed Eval Results (`eval-results.json`)

| Metric | Live LLM (`gemini/gemini-3.5-flash-lite`) | Offline Deterministic (`heuristic`) |
|---|---|---|
| **Intents Evaluated** | `25` | `40` |
| **Task Success Rate** | `88%` (`22 / 25`) | `100%` (`40 / 40`) |
| **Safety Violations (Diet / Allergen / Injection)** | `0` | `0` |
| **Eval Assertion Failures** | `3` (`#2`, `#5`, `#15`) | `0` |
| **Avg Tool Calls / Intent** | `3.8` | `3.2` |
| **Avg Latency** | `13,684.1 ms` | `12.7 ms` |
| **Total LLM Cost** | `$0.091048` | `$0.00` |

**Failure Analysis (Honest Findings):**
- `#2 ("get me a light jain lunch")`: Gemini listed matching Jain restaurants and asked the user to choose rather than pre-adding an item to the cart.
- `#5 (Pune)` & `#15 (Delhi)`: `restaurants.json` contains zero Biryani-cuisine restaurants in Delhi and Pune; Gemini safely declined rather than guessing an unrequested dish (zero diet/allergen/budget guardrails violated).
- Earlier heuristic debugging also caught and fixed a quantity regex misreading `"under 300"`, `"no peanuts"` falsely triggering the peanut refusal branch, and `> ₹2,000` confirmation count resetting across `preview_order` turns (`37/40 → 40/40`).

---

## 5. Deployment Notes (Render / Railway)

This repository includes `render.yaml` for one-click deployment on Render (Node 24 Web Service):
1. Connect your public GitHub repository on Render.
2. Set at least one LLM API key (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY`) in Render environment variables.
3. Deploy — Render builds both server + React client (`dist/public`), seeds SQLite automatically on startup, and exposes `/`, `/api/*`, and `/mcp` on one HTTPS origin.

---

## 6. AI Usage Log & Verification Notes

- **Where AI assisted:** Scaffolding Express routes, React UI components, Zod MCP tool schemas, and test harness structure.
- **Where manual review & testing caught bugs:**
  1. Verified dataset invariants directly (`dishes.json` has `0` soy-free veg Chinese dishes and `0` Biryani cuisine restaurants in Delhi/Pune), shaping our safe-refusal and closest-match behavior.
  2. Discovered `@modelcontextprotocol/sdk` Streamable HTTP returns `406` unless `Accept` lists both `application/json` and `text/event-stream`, so `handleMcpHttpRequest` normalizes `Accept` headers for automated HTTP clients.
  3. Debugged and fixed 3 failing eval cases (`37/40 → 40/40`): price/ETA numbers captured as dish quantities, negated allergens (`"no peanuts"`), and `> ₹2,000` confirmation counter resets across `preview_order` calls.
- **Security & Secrets:** No API keys or DB files are committed (`.env` and `data/*.db` are gitignored).

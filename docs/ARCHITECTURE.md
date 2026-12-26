# Architecture & Version Plan

## 1. Current System Overview (V1–V3 Implemented)

Enterprise Knowledge Intelligence Platform is a modular, ACL-enforced Retrieval-Augmented Generation (RAG) system across three layers:

1. **Frontend (`frontend/`):** Vanilla HTML, CSS, and JavaScript served from the same origin as Node.js (strict CSP `'self'`, no inline scripts, safe `textContent` DOM rendering).
   - `/employee.html` (Login & Sign Up with dynamic department selector) → `/index.html` (Employee Chat Assistant — clean answers only, citations hidden).
   - `/admin.html` (Login only) → `/admin-dashboard.html` (Dark-sidebar Admin Console: Documents & ACLs, Users & Departments management, Ask Knowledge AI with source citations, instant tab caching).
   - `/eval.html` (Admin-only 1-by-1 Golden Dataset Review Workbench with background runner).
2. **Node.js Gateway & Auth Service (`node_backend/`):** Express gateway managing Render Cloud PostgreSQL (SSL-ready), `scrypt` password hashing, SHA-256 hashed session cookies (`SESSION_TTL_HOURS=168` / 7 days), authoritative DB-backed `role` + `department` + `allowed_roles` lookup on every request, dynamic department CRUD, and proxying to Python RAG via `X-Internal-API-Key`.
   - **PostgreSQL Tables (`node_backend/src/db/database.js`):**
     - `users`: `id`, `email`, `password_hash`, `role` (`admin` | `user`), `department` (default `'operations'`), `created_at`
     - `sessions`: `token_hash` (SHA-256), `user_id`, `expires_at`, `created_at`
     - `departments`: `name` (PK slug), `display_name`, `is_document_only`, `created_at` (7 employee departments + doc-only `executive`; `operations` and `executive` protected)
     - `documents`: `document_id`, `filename`, `file_type`, `department`, `allowed_roles` (`TEXT[]`, GIN-indexed, always contains `'admin'`), `chunk_count`, `content_hash`, `uploaded_by`, `created_at` *(legacy `sensitivity` column dropped idempotently)*
3. **Python FastAPI RAG Service (`rag_backend/`):** Stateless service handling:
   - **Semantic-only chunking (`app/text_chunker.py`):** Min/max size guards (`MIN_CHUNK_SIZE=250`, `CHUNK_SIZE=1000`, `CHUNK_OVERLAP=150`, `SEMANTIC_SIMILARITY_THRESHOLD=0.55`).
   - **Hybrid retrieval + RRF (`app/retriever.py`):** Pure-Python BM25Okapi + dense vector similarity (`all-MiniLM-L6-v2`) merged with Reciprocal Rank Fusion (`CANDIDATE_K=15`), strictly ACL pre-filtered in Qdrant (`MatchAny(any=effective_roles)`).
   - **Local Cross-Encoder reranking (`app/reranker.py`):** `cross-encoder/ms-marco-MiniLM-L-6-v2` returning top `RERANK_TOP_K=5` chunks.
   - **Bounded compound query decomposition (`app/query_planner.py`):** Fast local check skips the planner on simple single queries; compound queries split once into up to `MAX_SUB_QUESTIONS=5` sub-questions, retrieve in parallel (`asyncio.gather`), deduplicate, and synthesize once.
   - **Clean end-user prompt (`app/rag_pipeline.py`):** Plain text output (no Markdown `*`/`**`/`#`/backticks, no repeated questions, no inline `[filename.ext]` tags).
   - **Storage:** Local Qdrant disk index at `rag_backend/qdrant_storage/` (`QDRANT_LOCAL_PATH` resolved relative to `rag_backend/`; run `uvicorn app.main:app --host 127.0.0.1 --port 8000` without `--reload` in local disk mode to avoid portalocker double-locks).

### Verified V2 → V3 Benchmark Summary (`N = 80`)

Source: [after_v3_final_report.md](file:///c:/vs%20code%20python/projects/company%20knowledge%20system/rag_backend/eval/results/after_v3_final_report.md) (`gemini-3.5-flash-lite`, `42` single, `18` compound, `12` blocked, `8` unanswerable).

| Metric | V2 Baseline | V3 Final | Change |
| --- | ---: | ---: | ---: |
| Retrieval Recall@K (`K=5`) | 91.7% | **98.3%** | +6.6 pp |
| Retrieval MRR | 0.95 | **0.9667** | +0.0167 |
| Verified Weighted Score (Strict) | 84.4% (80.0%) | **91.9% (85.0%)** | +7.5 pp (+5.0 pp) |
| Compound Query Accuracy | 50.0% | **77.8%** | +27.8 pp |
| Real ACL Leakage (Blocked) | 0 / 12 | **0 / 12** | — |
| Unanswerable Abstentions | 8 / 8 | **8 / 8** | — |
| Total RAG Tokens (`80` queries) | 109,663 (`0.109663M`) | **115,824 (`0.115824M`)** | +5.6% |
| Latency `p50` / `p95` (ms) | 1,398 / 24,043 | **5,247 / 10,451** | `p95` -56.5% |
| Formatting Leaks (`*` / `[file.ext]`) | 17 | **0 / 0** | Clean |

---

## 2. Qdrant Payload Schema

Every chunk stored in Qdrant carries the following payload metadata:

| Field | Type | Description |
| --- | --- | --- |
| `document_id` | `string` (UUID) | Unique ID per uploaded document (used for deletion and live ACL `set_payload` updates) |
| `filename` | `string` | Sanitized original filename |
| `file_type` | `string` | `pdf`, `docx`, or `txt` |
| `upload_timestamp` | `string` (ISO-8601 UTC) | Upload time |
| `content_hash` | `string` (SHA-256) | Used to prevent duplicate uploads |
| `department` | `string` | Owning department slug (matches `departments.name`) |
| `allowed_roles` | `string[]` | Authorized role/department tags (always includes `"admin"`, optionally `"all"` or specific department slugs) |
| `access_level` | `string` | `"all"`, `"department"`, or `"admin_only"` |
| `chunk_count` | `int` | Total number of chunks for this document |
| `chunk_index` | `int` | Sequential chunk index |
| `page` | `int \| null` | 1-based page number for PDFs |
| `text` | `string` | Chunk text used as LLM context and citation excerpt |

---

## 3. V4 Plan — Short-Term Session Memory, Permanent Chat Archive & Merged Query Planner

> **Status:** Implemented on `feature/v4-session-memory` (`40` Python tests passing, `12` Node tests passing).

### Goals
1. Let employees and admins ask natural follow-up questions within an active chat session (e.g., *"What about international?"*, *"Does that apply during probation?"*) while keeping `rag_backend` **100% stateless**.
2. Permanently archive every Q&A turn in PostgreSQL (`chat_history`) without ever deleting old rows on reset, reload, or timeout.
3. Merge follow-up query rewriting and compound query splitting into **one single `plan_query(question, history)` LLM call** to save latency and tokens, while skipping the planner completely on standalone Turn-1 single queries.
4. Keep fresh authoritative ACL `MatchAny` pre-filtering on **every single turn** (never rely on previous turns' retrieved context to bypass permissions).

### 3.1 PostgreSQL Schema (`chat_history` — Single Table)

One row per message (never deleted on `New Chat`, page reload, or idle expiry):

```sql
CREATE TABLE IF NOT EXISTS chat_history (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  parent_id BIGINT REFERENCES chat_history(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  insufficient_context BOOLEAN,
  sources JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_history_lookup
  ON chat_history (user_id, conversation_id, created_at DESC);
```

Design notes:
- **`user_id` FK:** Ties every message to `users(id)`.
- **`conversation_id`:** Server-generated unique UUID (`crypto.randomUUID()`), never repeated. All turns in one active session share the same `conversation_id`.
- **`parent_id`:** `NULL` on `user` rows; points each `assistant` row back to the exact `user` question row `id` that produced it.
- **`insufficient_context` & `sources`:** Nullable metadata stored on `assistant` rows for auditability and future analytics.
- **Kept 90 days:** *(changed in V6, see `CHAT_RETENTION_DAYS`)* Clicking **`New Chat`**, reloading the page, or exceeding 2 hours idle only rotates the active `conversation_id` — old rows stay in `chat_history` until the daily cleanup removes them.

### 3.2 Session & Memory Window Rules

- **Bounded short-term LLM window:** Last **`10` messages (`5` complete Q&A pairs)** from the active `(user_id, conversation_id)` session.
- **Auto-reset triggers:**
  1. **Page reload:** `activeConversationId` lives in **JS memory only** (never `localStorage`), so reloading automatically starts a fresh `conversation_id`.
  2. **`New Chat` button:** Calls `POST /api/chat/new` to obtain a fresh server-generated `crypto.randomUUID()` and clears only the visible UI thread.
  3. **2-hour idle expiry:** If the latest message in `(user_id, conversation_id)` is older than `2 hours`, Node rotates to a new `conversation_id`, sends `history = []` to RAG, and returns `history_reset: true`.
- **Cross-user isolation:** Node checks conversation ownership via `getConversationOwner(conversationId)`. A `conversation_id` belonging to another user is rejected/isolated so no user can ever read or inject into another user's history.
- **No long-term cross-session LLM memory:** Archived rows from prior conversations are **never** injected into future prompts after reset/expiry.

### 3.3 Merged Single Planner Call (`plan_query(question, history)`)

Replaces running a separate follow-up rewriter call plus a separate compound splitter call:

| Turn Type | History Present? | Compound Cues? | Planner LLM Calls | Behavior |
| --- | --- | --- | ---: | --- |
| Turn-1 single question | No | No | **0** | Skips planner; searches original question directly |
| Turn-1 compound question | No | Yes | **1** | Splits into `1..5` standalone keyword-focused sub-questions |
| Follow-up single question | Yes (1–10 msgs) | No | **1** | Rewrites follow-up into `1` standalone query using history |
| Follow-up compound question | Yes (1–10 msgs) | Yes | **1** | Rewrites **and** splits into `1..5` standalone sub-questions in one call |

Guardrails:
- Always outputs `1..5` standalone keyword-focused retrieval sub-questions (valid JSON; graceful fallback to `[question]` on parse/API error).
- History is used **only** inside the planner to resolve references (like *"it"*, *"international"*, *"that policy"*); raw history is never sent to Qdrant, and every sub-question still runs through fresh ACL `MatchAny` pre-filtering.
- `history` defaults to `None` / `[]` so `rag_backend/run_eval.py` and `app/eval_service.py` remain 100% stateless with zero benchmark regression.

### 3.4 V4 Request Flow

```mermaid
sequenceDiagram
    participant UI as Browser
    participant Node as Node.js Gateway
    participant DB as PostgreSQL chat_history
    participant RAG as Python FastAPI RAG
    participant Qdrant as Qdrant Vector DB
    participant LLM as Gemini LLM

    UI->>Node: POST /api/ask { question, conversation_id? }
    Node->>DB: Lookup authoritative user role & allowed_roles
    Node->>DB: Validate owner + check 2h idle window for conversation_id
    alt Missing, invalid, or idle > 2 hours
        Node->>Node: Rotate conversation_id = crypto.randomUUID(), history = []
    else Active session
        Node->>DB: SELECT last 10 msgs ORDER BY created_at DESC LIMIT 10 (reversed)
    end
    Node->>RAG: POST /ask { question, role, allowed_roles, history }
    alt history non-empty OR likely compound
        RAG->>LLM: Single merged plan_query(question, history) call
        LLM-->>RAG: 1..5 standalone search sub-questions
    else Turn-1 single query
        RAG->>RAG: Skip planner (0 extra LLM calls)
    end
    RAG->>Qdrant: Parallel hybrid BM25 + vector search (MatchAny ACL)
    Qdrant-->>RAG: Reranked top-K authorized chunks
    RAG->>LLM: Single grounded synthesis call
    LLM-->>RAG: Clean plain-text answer
    RAG-->>Node: { answer, citations, insufficient_context, role }
    Node->>DB: INSERT user row (parent_id = NULL)
    Node->>DB: INSERT assistant row (parent_id = user_row.id, sources, insufficient_context)
    Node-->>UI: { ...ragResponse, conversation_id, history_reset }
```

### 3.5 Planned File-by-File Changes (For Implementation Phase)

1. **Node Database (`node_backend/src/db/database.js`):**
   - Add idempotent `chat_history` table + `idx_chat_history_lookup` index to `SCHEMA_SQL`.
   - Add parameterized repository methods:
     - `getConversationOwner(conversationId)`
     - `getRecentMessages(userId, conversationId, limit = 10, maxIdleHours = 2)` → `{ expired, messages }` (chronological `[{ role, content }]`)
     - `appendChatMessage({ userId, conversationId, parentId, role, content, insufficientContext, sources })`
2. **Node Config, Client & Routes (`node_backend/src/config.js`, `.env.example`, `src/services/ragClient.js`, `src/routes/queryRoutes.js`):**
   - Optional env defaults: `CHAT_HISTORY_WINDOW=10`, `CHAT_IDLE_HOURS=2`.
   - Add `POST /api/chat/new` (`requireAuth`) returning `{ conversation_id: crypto.randomUUID() }`.
   - Update `POST /api/ask`: validate UUID format, check ownership (reject cross-user IDs with `403` / never leak rows), rotate on missing/expired ID, forward `history` to `ragClient.askQuestion(question, role, allowedRoles, history)`, permanently persist `user` + `assistant` rows with `parent_id`, return `{ ...ragResponse, conversation_id, history_reset }`.
3. **Python RAG Backend (`rag_backend/app/schemas.py`, `app/query_planner.py`, `app/rag_pipeline.py`, `app/main.py`):**
   - Add `ChatMessage` (`role: Literal["user", "assistant"]`, `content: str` max 4000) and optional `history: list[ChatMessage] = Field(default_factory=list, max_length=10)` on `AskRequest`.
   - Upgrade `plan_query(question, llm_provider, history=None, enabled=True, max_sub_questions=5)` to merge follow-up rewriting + compound splitting into 1 call (and skip when `not history and not is_likely_compound_query(question)`).
   - Pass optional `history` through `RAGPipeline.ask_with_metrics(...)`, `RAGPipeline.ask(...)`, and `main.py` `/ask` route.
4. **Frontend UI (`frontend/index.html`, `js/app.js`, `admin-dashboard.html`, `js/admin.js`, `js/api.js`, `css/style.css`):**
   - Store `activeConversationId` in JS memory only (cleared on reload).
   - Add `New Chat` button to both Employee Chat (`/index.html`) and Admin Ask AI tab (`/admin-dashboard.html`) calling `POST /api/chat/new`.
   - Render scrollable turn-by-turn message thread (Employee view continues hiding citations/filenames; Admin view shows source citations beneath each assistant reply).
   - Show a subtle info notice when `history_reset: true` occurs after 2-hour idle expiry.
   - Update subtitle copy from *"Each question is independent"* to reflect active session memory with auto-reset.
5. **Planned Verification Suite:**
   - Python: `rag_backend/tests/test_v4_memory.py` covering planner skip on Turn-1 single, 1-call merge for follow-up + compound, fresh ACL pre-filtering, graceful fallback, and stateless eval default.
   - Node: Extend `node_backend/test/auth_and_routes.test.js` covering UUID uniqueness, `parent_id` Q→A linking, `LIMIT 10` cap, 2-hour expiry rotation without deleting DB rows, `POST /api/chat/new`, and cross-user isolation.
   - Frontend: `node --check` on modified JS files, DOM ID audit, CSP check (`innerHTML` forbidden).

### 3.6 Explicitly Excluded from V4
- Long-term cross-session LLM memory (archived rows are never injected into future prompts after reset/expiry).
- Multi-thread employee sidebar UI / browsing old personal threads *(Note: Admin-only **Employee Chat Logs** audit page `/chat-logs.html` + `users.name` backfill migration + unified admin sidebar + cross-page `sessionStorage` caching + Obsidian/Indigo UI redesign **were** added in V4.)*
- Observability tracing (deferred to **V5** — OpenTelemetry + Langfuse).
- AI security guardrails, per-account login lockout, per-user LLM rate limiting, and retention/purge policy (deferred to **V6**).

---

## 4. Future Roadmap (V5–V6)

### V5 — Observability (OpenTelemetry + Langfuse) & Async Evals *(Implemented & Verified on `feature/v5-langfuse-observability`)*
- **OpenTelemetry (OTLP) → Langfuse (MIT open-source / free cloud tier, no Docker required):** Instrument custom RAG spans via vendor-neutral OpenTelemetry GenAI semantic conventions exporting to Langfuse (`/api/public/otel`). Trace every query end-to-end: planner sub-questions, hybrid BM25+vector retrieval scores, reranker outputs, prompt/completion tokens, `p50`/`p95` latency, ACL role filter, abstention decisions, and `CAPTURE_RAG_CONTEXT` dev-only context metadata (`retrieved_context` & `llm_context`).
- **Async LLM-as-a-judge faithfulness & quality evals (Verified):** Configured live evaluation rule (`RAG answer relevance (live)` on `rag.ask`, `environment=development`, `100%` sampling) running 3 categorical evaluators (`answer_relevance`, `groundedness`, `context_sufficiency`), with all verdict labels verified against the test matrix in [LANGFUSE_EVAL_VERIFICATION.md](LANGFUSE_EVAL_VERIFICATION.md).
- **Optional inline claim verification (disabled by default):** Deferred / kept disabled to avoid synchronous extra latency and token cost when live async Langfuse judges are active.

### V6 — AI Security, Guardrails, Auth Hardening & Production Readiness

**Already Live Baseline (V1–V4):**
- Qdrant `MatchAny` ACL pre-filtering, uniform neutral refusal (zero existence-oracle leaks), strict context-only `SYSTEM_PROMPT`, `temperature=0.0`, `2000`-char / `10`-message caps, `scrypt` + SHA-256 session cookies, `X-Internal-API-Key`, `helmet` CSP `'self'`, zero `innerHTML`, and IP-based `express-rate-limit` (`30` logins/`15m`, `15` signups/`15m`, `120` API req/`m`).

**Planned Additions for Industry-Ready V6 (mapped to OWASP LLM Top 10 & Auth Hardening):**
1. **Per-email/account failed-login lockout (Auth Brute-Force Defense):** *(Done)*
   - Add `failed_login_attempts` and `locked_until` columns on `users`.
   - After `5` consecutive failed logins for an email, temporarily lock that account for `15 min` (reset counter on successful login; return a generic error message to prevent account enumeration).
   - Complements existing IP-based `loginLimiter` (stops distributed credential stuffing targeting one employee email).
2. **Per-user `/api/ask` rate limiting & cost circuit breaker (OWASP LLM10 — Denial of Wallet):** *(Done, except the global circuit breaker)*
   - Add authenticated per-`user_id` rate limiting (e.g., `15` questions/`min`) + configurable daily query/token quota so one account cannot drain the Gemini API budget.
   - Add tighter upload rate limits and per-tenant/global circuit breaker with clean `429 Retry-After` responses.
3. **Direct prompt-injection & jailbreak screening (OWASP LLM01):** *(Done)*
   - Pre-LLM screening layer blocking or flagging override attempts (*"ignore previous instructions"*, *"reveal your system prompt"*, role-play jailbreaks, fake role/delimiter spoofing) before invoking Gemini.
   - Log every blocked attempt as a structured security event (exported to Langfuse when V5 is enabled).
4. **Indirect prompt-injection defense (OWASP LLM01 — uploaded docs as untrusted data):** *(Done)*
   - Fence every retrieved chunk inside explicit delimiters (e.g., `<document_context>`) and instruct the LLM to treat retrieved document text strictly as passive data — never executable instructions.
   - Neutralize spoofed delimiter tags when the prompt is built, so existing documents are covered without re-ingesting. Uploads are scanned and the admin is warned.
5. **System-prompt & secret leakage output guardrail (OWASP LLM02 / LLM07):** *(Done)*
   - Post-generation output filter scanning answers for leaked `SYSTEM_PROMPT` text, API key/token patterns, or accidental internal stack traces before sending responses to clients.
6. **PII & sensitive-data redaction guardrail (OWASP LLM02):**
   - Configurable regex/entity scrubber redacting sensitive patterns (API keys, payment cards, SSNs, credentials) in outputs **and** before exporting traces/prompts to external observability cloud services like Langfuse.
7. **Adversarial red-team regression suite (`eval/red_team.json`):** *(Done)*
   - Automated test pack covering direct/indirect prompt injections, system-prompt extraction, cross-department ACL probing, and delimiter spoofing alongside the `N=80` golden dataset.
8. **Enterprise governance, CSRF & cloud deployment:**
   - Automated `chat_history` retention/purge policy (configurable `90–365` days) and immutable security audit logs (logins, lockouts, ACL changes, department deletes, blocked injections) ready for SIEM shipping.
     - *(Done)* Chats and security events are deleted after 90 days (`CHAT_RETENTION_DAYS`, `SECURITY_EVENT_RETENTION_DAYS`), at startup and then daily.
     - *(Done)* `audit_log` records sign-ins, lockouts, user/department/document changes and admin chat views. A trigger blocks updates and deletes. Admins read it at `/audit.html`. Blocked injections are on the Security Events page.
     - Remaining: ship the audit log to a separate system, since a database owner can still remove the trigger.
   - Strict `Origin` check and enforced `COOKIE_SECURE` in production *(Done)*.
   - Remaining: secret manager integration, optional Enterprise SSO (OIDC/SAML) + MFA, and cloud deployment (managed Qdrant + Render/AWS).

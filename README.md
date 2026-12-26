# Enterprise Knowledge Intelligence Platform (V4)

An ACL-enforced, document-grounded enterprise RAG platform with dynamic department management, hybrid retrieval + reranking, bounded short-term session memory, a PostgreSQL chat archive (kept 90 days), an audit log, and a Golden Dataset evaluation workbench.

- **Frontend (`frontend/`):** Vanilla HTML, CSS, and JavaScript (no framework/build step, strict `'self'` CSP, safe `textContent` rendering, shared `ui.js` helpers, in-memory TTL caching, shimmer skeletons, and inline non-blocking AI thinking indicators).
  - `/employee.html` — Employee Login & Sign Up (dynamic department picker).
  - `/admin.html` — Admin Login only (no public sign up).
  - `/index.html` — Employee Chat Assistant (citations hidden, prompt suggestions, copy button, 5-turn session memory with `New Chat`, auto-reset on reload or 2 hours idle).
  - `/admin-dashboard.html` — Dark-sidebar Admin Console (KPI cards, multi-file upload, live Qdrant/Postgres ACL editing, Users & Departments CRUD + safe force-delete, cited Admin Ask AI).
  - `/eval.html` — Admin-only 1-by-1 Golden Dataset Review Workbench with background runner (defaults to `after_v3_final`).
- **Node.js Gateway & Auth (`node_backend/`):** Express gateway backed by PostgreSQL (Render Cloud Postgres SSL-ready), `scrypt` password hashing, SHA-256 hashed 7-day session cookies (`SESSION_TTL_HOURS=168`), authoritative DB-backed role/ACL lookup on every request, `chat_history` archive kept for `CHAT_RETENTION_DAYS=90` (`user_id` FK, unique `conversation_id`, `parent_id` linking `assistant` → `user`), and `X-Internal-API-Key` proxying to FastAPI.
- **Python RAG Backend (`rag_backend/`):** Stateless FastAPI service featuring:
  - Semantic-only chunking (`MIN_CHUNK_SIZE=250`, `CHUNK_SIZE=1000`, `SEMANTIC_SIMILARITY_THRESHOLD=0.55`).
  - Hybrid BM25Okapi + dense vector search (`all-MiniLM-L6-v2`) merged with Reciprocal Rank Fusion (`CANDIDATE_K=15`), strictly ACL pre-filtered in Qdrant (`MatchAny`).
  - Local Cross-Encoder reranking (`cross-encoder/ms-marco-MiniLM-L-6-v2`, `RERANK_TOP_K=5`).
  - Single merged `plan_query(question, history)` call combining follow-up rewriting and compound query decomposition (skips completely on Turn-1 single queries; caps at `5` parallel sub-questions).
  - Clean plain-text end-user prompt with built-in assistant identity and zero-leak uniform abstention:

> `"I couldn't find any relevant information in the documents you have access to."`

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full architecture diagram and V5–V6 roadmap, and [rag_backend/eval/results/after_v3_final_report.md](rag_backend/eval/results/after_v3_final_report.md) for the verified V2 → V3 benchmark report (`N = 80`).

---

## Project Structure

```text
company knowledge system/
├── docs/ARCHITECTURE.md
├── docker-compose.yml
├── .env.example
├── frontend/                  # Vanilla HTML, CSS, JS UI (served by Node backend)
│   ├── employee.html          # Employee login / signup
│   ├── admin.html             # Admin login only
│   ├── index.html             # Employee chat assistant (citations hidden)
│   ├── admin-dashboard.html   # Admin console (docs/ACLs, users/depts, Ask AI)
│   ├── eval.html              # Golden dataset review workbench
│   ├── css/style.css          # Obsidian Slate × Electric Indigo design system
│   └── js/
│       ├── api.js             # Fetch client, TTL cache, tiered loaders
│       ├── ui.js              # Shared CSP-safe chat & DOM helpers
│       ├── auth.js
│       ├── app.js
│       ├── admin.js
│       └── eval.js
├── node_backend/              # Auth, RBAC, dynamic depts, chat_history, RAG proxy
│   ├── package.json
│   ├── .env.example
│   ├── Dockerfile
│   ├── src/
│   │   ├── app.js
│   │   ├── config.js
│   │   ├── logger.js
│   │   ├── server.js
│   │   ├── db/
│   │   │   ├── database.js
│   │   │   └── syncFromRag.js
│   │   ├── middleware/
│   │   │   ├── authMiddleware.js
│   │   │   └── errorHandler.js
│   │   ├── routes/
│   │   │   ├── authRoutes.js
│   │   │   ├── departmentRoutes.js
│   │   │   ├── documentRoutes.js
│   │   │   ├── evalRoutes.js
│   │   │   ├── queryRoutes.js
│   │   │   └── userRoutes.js
│   │   └── services/
│   │       ├── authService.js
│   │       ├── passwordService.js
│   │       └── ragClient.js
│   └── test/auth_and_routes.test.js
└── rag_backend/               # Stateless FastAPI RAG pipeline, ingestion & eval
    ├── company_docs/          # Local PDF/DOCX/TXT corpus + optional acl_manifest.json
    ├── eval/
    │   ├── golden_dataset.json
    │   └── results/           # Official V2 baseline & V3 final reports
    ├── ingest.py              # Standalone ingestion script
    ├── run_eval.py            # CLI golden dataset evaluator
    ├── requirements.txt
    ├── .env.example
    ├── Dockerfile
    ├── app/
    │   ├── auth.py
    │   ├── config.py
    │   ├── embedding_service.py
    │   ├── eval_service.py
    │   ├── exceptions.py
    │   ├── ingestion_service.py
    │   ├── llm_service.py
    │   ├── logger.py
    │   ├── main.py
    │   ├── qdrant_store.py
    │   ├── query_planner.py
    │   ├── rag_pipeline.py
    │   ├── reranker.py
    │   ├── retriever.py
    │   ├── schemas.py
    │   ├── text_chunker.py
    │   ├── text_extractor.py
    │   └── validation.py
    └── tests/
```

---

## Local Development Setup

### 1. Python RAG Backend

```powershell
cd rag_backend
python -m venv .venv
.venv\Scripts\activate          # macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
copy .env.example .env          # macOS/Linux: cp .env.example .env
```

Set `INTERNAL_API_KEY` (matching `node_backend/.env`) and `GEMINI_API_KEY` (or switch `LLM_PROVIDER` to `groq`, `openai`, or `openai_compatible`). Leave `QDRANT_URL=` empty for local on-disk storage in `rag_backend/qdrant_storage/`.

Start FastAPI (**without `--reload`** in local Qdrant disk mode — `--reload` spawns two processes that contend on Qdrant's folder lock):

```powershell
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

### 2. Node.js Backend (serves Frontend + Auth + PostgreSQL + Gateway)

```powershell
cd node_backend
npm install
copy .env.example .env
```

Set `DATABASE_URL` (Render Cloud Postgres External Database URL — SSL auto-enables for `render.com` URLs) and matching `INTERNAL_API_KEY`. On startup, `npm start` idempotently creates/migrates `users`, `sessions`, `departments`, `documents`, and `chat_history`.

```powershell
npm start
```

Open `http://127.0.0.1:3000`:
- **Employee Portal:** `/employee.html` → `/index.html`
- **Admin Portal:** `/admin.html` → `/admin-dashboard.html`
- **Evaluation Workbench (Admin):** `/eval.html`

> In **development** mode only, if `users` is empty and `SEED_*_PASSWORD` env vars are unset, demo accounts are seeded with a warning (`admin@mail.com` / `admin@123` and `employee@mail.com` / `User@12345`). Always set strong passwords via `.env` before deploying.

### 3. Batch Ingest & Sync Local Documents (Optional)

Stop `uvicorn` first if using local Qdrant disk mode, then:

```powershell
cd rag_backend
python ingest.py
# Restart uvicorn, then mirror Qdrant metadata into PostgreSQL:
cd ..\node_backend
npm run sync-docs
```

---

## Docker Compose Setup

```bash
cp .env.example .env
# Fill in INTERNAL_API_KEY, GEMINI_API_KEY, DATABASE_URL, and seed passwords
docker compose up --build
```

- Web App (Frontend + Node Backend): `http://127.0.0.1:3000`
- Qdrant: `http://127.0.0.1:6333` (`rag-backend` stays internal on port `8000`)

---

## Running Tests

Stop `uvicorn` before running the full `pytest` suite if using local Qdrant disk mode (to avoid portalocker lock contention with `test_api.py` and `test_v4_memory.py`).

```powershell
# Python RAG backend tests
cd rag_backend
pytest -q tests

# Node.js backend tests
cd ..\node_backend
npm test
```

---

## Public Demo

`DEMO_MODE=true` adds "Try as Employee" and "Try as Admin" buttons, made-up documents and read-only accounts. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) to run it on one small AWS server.

---

## Security Baseline

- `crypto.scrypt` password hashing with unique per-user salts and `crypto.timingSafeEqual` verification.
- Opaque random session tokens stored in PostgreSQL **only as SHA-256 hashes** (`HttpOnly`, `SameSite=Lax`, configurable `Secure`, 7-day TTL).
- Authoritative DB-backed `role`, `department`, and `allowed_roles` lookup on every request; client-supplied roles and cross-user `conversation_id`s are rejected/ignored.
- Admin-only upload/ACL/delete/department/eval routes enforced on **both** Node and Python (`403 Forbidden`) with constant-time verified `X-Internal-API-Key`.
- Append-only `audit_log` (sign-ins, user, department and document changes, chat views). A database trigger rejects edits and deletes.
- Uniform neutral refusal message prevents existence-oracle leaks for restricted documents.
- Strict CSP (`default-src 'self'`, no inline scripts/styles), safe `textContent` rendering (zero `innerHTML`), secret log redaction, and in-memory-only frontend caching.

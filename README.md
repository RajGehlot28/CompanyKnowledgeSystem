# Enterprise Knowledge Intelligence Platform (V2)

A clean, modular document-based RAG application with role- & department-level ACLs (`admin`, `hr`, `sales`, `legal`, `finance`, `engineering`, `marketing`, `operations`):

- **Frontend (`frontend/`):** Polished vanilla HTML, CSS, and JavaScript (no framework/build step), served from the Node backend.
  - **Employee Portal (`/employee.html`):** Login & Sign Up toggle (employees pick their department at signup: `hr`, `sales`, `legal`, `finance`, `engineering`, `marketing`, or `operations`).
  - **Admin Portal (`/admin.html`):** Login only (no public sign up).
  - **Employee Dashboard (`/index.html`):** Read-only authorized document inventory (searchable) + stateless cited Q&A.
  - **Admin Dashboard (`/admin-dashboard.html`):** Sidebar console with KPI summary cards, multi-file upload with ACL metadata (`department`, `sensitivity`, `allowed_roles`), live **Edit ACL** modal (syncs PostgreSQL + Qdrant without re-embedding), delete, **Users & Departments** reassignment, and full Q&A access.
- **Node.js Backend (`node_backend/`):** Express gateway managing PostgreSQL `users`, `sessions`, and `documents` ACL metadata (Render Cloud Postgres SSL-ready), authoritative role/department lookup by `user_id` on every request, and `sync-docs` helper.
- **Python RAG Backend (`rag_backend/`):** Stateless FastAPI service handling document validation, in-memory extraction (`PyMuPDF`, `python-docx`, UTF-8 TXT), chunking, configurable embeddings (`all-MiniLM-L6-v2` default or OpenAI), Qdrant vector storage with `allowed_roles` pre-filtering (`MatchAny`), live `PATCH /documents/{id}` metadata updates (`set_payload`), and Gemini (`gemini-3.5-flash-lite`) answer generation.

### Syncing Local Folder-Ingested Docs into PostgreSQL

When ingesting via `python ingest.py` (supports optional `company_docs/acl_manifest.json` for per-file `department`, `sensitivity`, `allowed_roles`):

```powershell
# 1. Start Python RAG backend (port 8000)
# 2. Mirror Qdrant document metadata into PostgreSQL:
cd node_backend
npm run sync-docs
```

> **Core Principle:** Document-grounded answers only. Every question is processed independently with no conversation history or memory. If the uploaded documents authorized for the user's role do not contain sufficient evidence, the system responds:
>
> `"I couldn't find sufficient information in the uploaded documents to answer this question."`

---

## Project Structure

```text
company knowledge system/
├── frontend/                  # Vanilla HTML, CSS, JS UI (served by Node backend)
│   ├── index.html
│   ├── css/style.css
│   └── js/
│       ├── api.js
│       └── app.js
├── node_backend/              # Auth, RBAC lookup, static host, RAG proxy
│   ├── package.json
│   ├── .env.example
│   ├── Dockerfile
│   ├── src/
│   │   ├── config.js
│   │   ├── logger.js
│   │   ├── app.js
│   │   ├── server.js
│   │   ├── db/database.js
│   │   ├── middleware/
│   │   │   ├── authMiddleware.js
│   │   │   └── errorHandler.js
│   │   ├── routes/
│   │   │   ├── authRoutes.js
│   │   │   ├── documentRoutes.js
│   │   │   └── queryRoutes.js
│   │   └── services/
│   │       ├── authService.js
│   │       ├── passwordService.js
│   │       └── ragClient.js
│   └── test/auth_and_routes.test.js
├── rag_backend/               # Stateless FastAPI RAG pipeline + ingest.py
│   ├── company_docs/          # Drop PDF/DOCX/TXT docs here (all/ & admin_only/)
│   ├── ingest.py              # Standalone once-only ingestion script
│   ├── requirements.txt
│   ├── .env.example
│   ├── Dockerfile
│   ├── app/
│   │   ├── config.py
│   │   ├── logger.py
│   │   ├── exceptions.py
│   │   ├── schemas.py
│   │   ├── auth.py
│   │   ├── validation.py
│   │   ├── text_extractor.py
│   │   ├── text_chunker.py
│   │   ├── embedding_service.py
│   │   ├── qdrant_store.py
│   │   ├── retriever.py
│   │   ├── llm_service.py
│   │   ├── rag_pipeline.py
│   │   ├── ingestion_service.py
│   │   └── main.py
│   └── tests/
├── docs/ARCHITECTURE.md
├── docker-compose.yml
├── .env.example
└── README.md
```

---

## Local Development Setup

### 1. Start Qdrant (optional — local disk mode works without Docker)

If you have Docker:

```bash
docker run -d --name eki-qdrant -p 6333:6333 -v qdrant_storage:/qdrant/storage qdrant/qdrant:v1.13.6
```

If you leave `QDRANT_URL=` empty in `rag_backend/.env`, `qdrant-client` automatically stores vectors on disk in `rag_backend/qdrant_storage`.

### 2. Run the Python RAG Backend

```bash
cd rag_backend
python -m venv .venv
# Windows:
.venv\Scripts\activate
# macOS/Linux:
# source .venv/bin/activate

pip install -r requirements.txt
copy .env.example .env   # Windows (use cp on macOS/Linux)
```

Edit `rag_backend/.env` and set:
- `INTERNAL_API_KEY` (already generated and matched with `node_backend/.env` when `.env` files were created)
- `GEMINI_API_KEY` (from Google AI Studio — default model `gemini-3.5-flash-lite`; or switch `LLM_PROVIDER` to `groq`, `openai`, or `openai_compatible`)
- Optionally `QDRANT_URL=http://localhost:6333` if using Docker Qdrant

Start FastAPI:

```bash
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

### 3. Ingest Company Documents (Once Only)

Drop `.pdf`, `.docx`, or `.txt` files into `rag_backend/company_docs/`:
- `rag_backend/company_docs/all/` — visible to **both** `admin` and `user` roles (e.g., `all/hr/`, `all/sales/`).
- `rag_backend/company_docs/admin_only/` — visible **only** to `admin` (e.g., `admin_only/legal_compliance/`).

Run the standalone ingestion script from `rag_backend/`:

```bash
cd rag_backend
python ingest.py
```

Re-running `python ingest.py` automatically skips files already indexed in Qdrant (SHA-256 content-hash check) and only ingests new files. There is intentionally no upload form in the frontend UI for now; the UI displays indexed documents and answers questions.

*(In local Qdrant disk mode where `QDRANT_URL` is empty, stop `uvicorn` before running `python ingest.py` because Qdrant's local storage locks the folder for one process at a time.)*

### 4. Run the Node.js Backend (serves Frontend + Auth + API Gateway)

```bash
cd node_backend
npm install
copy .env.example .env   # Windows (use cp on macOS/Linux)
```

Edit `node_backend/.env` and set:
- `DATABASE_URL` — paste your **Render Cloud Postgres External Database URL** (from Render Dashboard → your Postgres DB → **Info** → **Connections** → **External Database URL**). SSL is enabled automatically for `render.com` URLs (`DB_SSL=true`, `DB_SSL_REJECT_UNAUTHORIZED=false`).
  *(Alternatively, fill `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD`.)*
- `INTERNAL_API_KEY` (must match `rag_backend/.env`)
- `SEED_ADMIN_PASSWORD` and `SEED_USER_PASSWORD` (optional in development)

Start Node:

```bash
npm start
```

Open `http://127.0.0.1:3000` in your browser:
- **Employee Portal (`/employee.html`):** Login & Sign Up (creates `user` role accounts only)
- **Admin Portal (`/admin.html`):** Login only (no public sign up)
- Swap between portals using the link at the bottom of either card.

> In **development** mode only, if `SEED_ADMIN_PASSWORD` / `SEED_USER_PASSWORD` are unset when the PostgreSQL `users` table is first created, dev-only demo accounts are seeded (`admin@mail.com` / `admin@123` and `employee@mail.com` / `User@12345`) with a startup warning. Always set explicit strong passwords via `.env` before deploying.

---

## Docker Compose Setup

```bash
cp .env.example .env
# Edit .env with strong INTERNAL_API_KEY, LLM_API_KEY, and seed passwords
docker compose up --build
```

- Web App (Frontend + Node Backend): `http://127.0.0.1:3000`
- Qdrant: `http://127.0.0.1:6333` (RAG backend runs on the internal Compose network only, port `8000` is not publicly exposed)

---

## Running Tests

### Python RAG Backend (`pytest`)

```bash
cd rag_backend
pytest -v
```

### Node.js Backend (`node --test`)

```bash
cd node_backend
npm test
```

---

## Key Security Baseline (V1)

- Passwords hashed with Node `crypto.scrypt` + per-user random salt and verified via `crypto.timingSafeEqual`.
- Opaque random session tokens stored in PostgreSQL **only as SHA-256 hashes** (`HttpOnly`, `SameSite=Lax`, configurable `Secure`).
- Authoritative user `role` is looked up from the `users` table using `user_id` on every request; client-supplied roles are ignored.
- Admin-only upload/delete enforced on **both** Node backend and Python RAG backend (`403 Forbidden`).
- Node → Python communication authenticated via constant-time verified `X-Internal-API-Key`.
- Uploaded files are processed strictly in memory with extension, size, signature/ZIP-bomb checks, filename sanitization, path traversal blocking, and SHA-256 duplicate detection.
- Strict CSP (`default-src 'self'`, no inline scripts) and safe DOM rendering (`textContent`, never untrusted `innerHTML`).
- Secret redaction in both Python and Node loggers; stack traces and secrets are never returned to clients.

### Out of Scope for V1 (Planned Future Improvements)

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for planned future versions (hybrid search, reranking, query rewriting, conversational memory, RAG evaluation & observability, advanced prompt-injection/jailbreak defenses, ABAC, audit logging, SSO, and cloud deployment).

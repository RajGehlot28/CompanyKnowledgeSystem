# Architecture Documentation — V2

## 1. System Overview (V2: RBAC, Department ACLs & Dashboards)

V2 builds directly on V1 with industry-standard document-level ACL metadata synced across PostgreSQL and Qdrant:

- **PostgreSQL (`node_backend/src/db/database.js`):**
  - `users`: `id`, `email`, `password_hash`, `role` (`admin` | `user`), `department` (`hr` | `sales` | `legal` | `finance` | `engineering` | `marketing` | `operations`), `created_at`
  - `sessions`: `token_hash` (SHA-256), `user_id`, `expires_at`, `created_at`
  - `documents`: `document_id`, `filename`, `file_type`, `department`, `sensitivity` (`public` | `internal` | `confidential`), `allowed_roles` (`TEXT[]`, GIN-indexed, always contains `'admin'`), `chunk_count`, `content_hash`, `uploaded_by`, `created_at`
- **Qdrant (`rag_backend/app/qdrant_store.py`):**
  - Stores `department`, `sensitivity`, and `allowed_roles` on every chunk payload.
  - Pre-filters every vector search with `MatchAny(any=effective_roles)` (`["admin"]` for admins; `["all", user.department]` for employees).
  - Supports live permission updates (`PATCH /documents/{id}` → Qdrant `set_payload`) with zero re-embedding.
- **Dashboards (`frontend/`):**
  - `/employee.html` (Login & Sign Up with department selection) → `/index.html` (Employee Dashboard)
  - `/admin.html` (Login only) → `/admin-dashboard.html` (Admin Console: Documents & ACLs, Users & Departments, Ask AI)

1. **Frontend (`frontend/`)** — Vanilla HTML, CSS, and JavaScript served from the same origin as the Node backend.
2. **Node.js Gateway & Auth Service (`node_backend/`)** — Handles login/logout, manages `users` and `sessions` in PostgreSQL (`pg`, Render Cloud Postgres SSL-ready), looks up the authenticated user's `role` from the database by `user_id`, enforces RBAC on document routes, and proxies authorized requests to the Python RAG backend.
3. **Python RAG Service (`rag_backend/`)** — Stateless FastAPI service that handles document validation, in-memory extraction, chunking, embeddings, Qdrant CRUD, role-filtered vector similarity search, and grounded LLM generation.

```mermaid
sequenceDiagram
    participant UI as Browser (HTML/CSS/JS)
    participant Node as Node.js Backend
    participant DB as PostgreSQL (users, sessions)
    participant RAG as Python FastAPI RAG
    participant Qdrant as Qdrant Vector DB
    participant LLM as LLM Provider

    UI->>Node: POST /api/auth/login (username, password)
    Node->>DB: SELECT user by username, verify scrypt hash
    Node->>DB: INSERT session (SHA-256 token hash, user_id, expires_at)
    Node-->>UI: Set-Cookie (HttpOnly) + { user }

    UI->>Node: POST /api/ask { question }
    Node->>DB: Lookup session -> user_id -> authoritative role
    Node->>RAG: POST /ask (X-Internal-API-Key, X-User-Role, { question, role })
    RAG->>Qdrant: Vector similarity search filtered by allowed_roles
    Qdrant-->>RAG: Top-K authorized chunks
    RAG->>LLM: Strict context-only prompt (no history/memory)
    LLM-->>RAG: Grounded answer (or exact fallback message)
    RAG-->>Node: { answer, citations, insufficient_context, role }
    Node-->>UI: Response rendered safely with textContent
```

---

## 2. Qdrant Payload Schema

Every chunk stored in Qdrant carries the following payload metadata:

| Field | Type | Description |
| --- | --- | --- |
| `document_id` | `string` (UUID) | Unique ID per uploaded document (used for deletion) |
| `filename` | `string` | Sanitized original filename |
| `file_type` | `string` | `pdf`, `docx`, or `txt` |
| `upload_timestamp` | `string` (ISO-8601 UTC) | Upload time |
| `content_hash` | `string` (SHA-256) | Used to prevent duplicate uploads |
| `allowed_roles` | `string[]` | `["admin", "user"]` or `["admin"]` |
| `access_level` | `string` | `"all"` or `"admin_only"` |
| `chunk_count` | `int` | Total number of chunks for this document |
| `chunk_index` | `int` | Sequential chunk index |
| `page` | `int \| null` | 1-based page number for PDFs |
| `text` | `string` | Chunk text used as LLM context and citation excerpt |

---

## 3. V1 Scope Boundaries

### Included in V1
- Multi-file upload (`.pdf`, `.docx`, `.txt`) with validation and duplicate prevention.
- Configurable chunking (`CHUNK_SIZE`, `CHUNK_OVERLAP`).
- Configurable embedding provider (`sentence_transformers` or `openai`).
- Configurable LLM provider (`gemini` default, `groq`, `openai`, or `openai_compatible`).
- Pure vector similarity search in Qdrant with `TOP_K` and `MIN_SIMILARITY_SCORE`.
- Strict document-grounded answers with citations and exact fallback wording.
- Independent, stateless questions (no conversation memory).
- Document listing and deletion (removing all associated vectors).
- Login/logout with DB-backed role lookup (`admin` / `user`) forwarded to RAG backend.

### Explicitly Excluded (Future Work)
- **Advanced RAG (future):**
  - Hybrid search, reranking, query rewriting, agentic workflows, knowledge graphs, external web search.
  - **Multi-question query decomposition:**
    1. *Decompose once:* Use the LLM to split compound queries into a capped list of **3–5 sub-questions** (leave single questions untouched).
    2. *Retrieve in parallel:* Run role-filtered Qdrant vector searches concurrently (`asyncio.gather`) for each sub-question and deduplicate retrieved chunks.
    3. *Synthesize once:* Make one final LLM call with all gathered context to produce a single unified answer with citations — explicitly marking `"insufficient information"` for any sub-question not supported by the documents.
- **Memory (future):** Short-term conversational memory, long-term user memory, chat history persistence.
- **Evaluation & Observability (future):** Offline/online RAG evals, faithfulness metrics, latency/cost dashboards, experiment tracking.
  - **Optional claim verification (V5):** Post-generation claim-level faithfulness check (NLI or judge pass comparing each claim against retrieved chunks) to flag or strip unsupported claims before returning answers; intentionally deferred from V2/V3.
- **Enterprise Security & Deployment (future):**
  - Advanced prompt-injection and jailbreak detection / adversarial input defense.
  - Fine-grained ABAC and document-level/department-level ACLs.
  - Enterprise SSO (OIDC/SAML), MFA, and CSRF double-submit tokens for cross-site deployments.
  - Audit logging, centralized SIEM shipping, secret manager integration, and AWS deployment.

---

## 4. Extensibility Notes

- **Fine-grained ACL metadata (target for final version):** Move beyond the V1 `all/` and `admin_only/` folder convention to industry-standard document-level permission metadata (`allowed_roles`, `allowed_groups`, `department`, `sensitivity`) synced from source systems or managed in a metadata store/DB, keeping Qdrant pre-filtering (`MatchAny`) on `allowed_roles`.
- **Database layer:** `node_backend/src/db/database.js` isolates all parameterized PostgreSQL queries behind repository methods (`findUserByUsername`, `findUserById`, `getUserRoleById`, session CRUD) and handles Render Cloud Postgres SSL/TLS cleanly.
- **Embedding & LLM providers:** `rag_backend/app/embedding_service.py` and `llm_service.py` use clean `Protocol` interfaces and factory functions.
- **Retrieval upgrades:** `VectorRetriever.retrieve(question, role)` encapsulates retrieval behind a single method for future retrieval strategies without modifying API routes.

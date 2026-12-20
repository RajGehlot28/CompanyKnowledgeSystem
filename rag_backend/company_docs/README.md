# Company Knowledge Documents Folder

Drop your `.pdf`, `.docx`, and `.txt` documents here, then run the once-only ingestion script from `rag_backend/`:

```bash
python ingest.py
```

## Folder Access Rules

- `all/` — Documents visible to **both** `admin` and `user` roles (e.g., `all/hr/`, `all/sales/`).
- `admin_only/` — Documents visible **only** to `admin` users (e.g., `admin_only/legal_compliance/`).
- Any subfolder names (like `hr/`, `sales/`, `legal_compliance/`) are supported automatically.

## Once-Only Ingestion

`ingest.py` hashes each file's bytes (SHA-256) and checks Qdrant before extracting or embedding. Running `python ingest.py` again safely skips files that are already indexed and only adds new documents.

> **Note for local Qdrant mode (`QDRANT_URL` empty):** Stop the FastAPI server (`uvicorn`) before running `python ingest.py` because Qdrant's local disk storage allows one process at a time. When using Docker/server Qdrant (`QDRANT_URL=http://localhost:6333`), both can run simultaneously.

"""End-to-end API tests covering auth, RBAC, multi-upload, dedup, Q&A, and deletion."""

from fastapi.testclient import TestClient

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.main import create_app
from tests.conftest import (
    TEST_INTERNAL_KEY,
    RecordingLLMProvider,
    make_memory_store,
)


def _headers(role: str, api_key: str = TEST_INTERNAL_KEY) -> dict[str, str]:
    return {"X-Internal-API-Key": api_key, "X-User-Role": role}


def test_full_upload_ask_delete_workflow_and_rbac(test_settings, fake_embeddings):
    store = make_memory_store()
    llm = RecordingLLMProvider(reply="Remote work is two days per week [remote.txt].")
    app = create_app(
        settings=test_settings,
        embedding_provider=fake_embeddings,
        vector_store=store,
        llm_provider=llm,
    )

    with TestClient(app) as client:
        # Missing internal key is rejected
        unauth = client.get("/documents", headers={"X-User-Role": "admin"})
        assert unauth.status_code == 401

        # Non-admin cannot upload
        forbidden_upload = client.post(
            "/documents",
            headers=_headers("user"),
            files=[("files", ("remote.txt", b"Remote work policy.", "text/plain"))],
        )
        assert forbidden_upload.status_code == 403

        # Admin uploads two valid files (one duplicate) and one invalid file
        upload_res = client.post(
            "/documents",
            headers=_headers("admin"),
            data={"access_level": "all"},
            files=[
                ("files", ("remote.txt", b"Remote work policy allows two days per week.", "text/plain")),
                ("files", ("remote_dup.txt", b"Remote work policy allows two days per week.", "text/plain")),
                ("files", ("malware.exe", b"binary", "application/octet-stream")),
            ],
        )
        assert upload_res.status_code == 200
        body = upload_res.json()
        assert body["uploaded_count"] == 1
        assert body["duplicate_count"] == 1
        assert body["error_count"] == 1
        doc_id = body["results"][0]["document"]["document_id"]

        # Admin uploads an admin-only document
        admin_upload = client.post(
            "/documents",
            headers=_headers("admin"),
            data={"access_level": "admin_only"},
            files=[
                ("files", ("exec.txt", b"Executive payroll bonus schedule confidential.", "text/plain")),
            ],
        )
        assert admin_upload.status_code == 200

        # Listing respects roles
        user_docs = client.get("/documents", headers=_headers("user")).json()["documents"]
        admin_docs = client.get("/documents", headers=_headers("admin")).json()["documents"]
        assert len(user_docs) == 1
        assert len(admin_docs) == 2

        # Mismatched role in header vs body is rejected
        mismatch = client.post(
            "/ask",
            headers=_headers("user"),
            json={"question": "remote work policy", "role": "admin"},
        )
        assert mismatch.status_code == 400

        # User gets answer from public doc
        ask_public = client.post(
            "/ask",
            headers=_headers("user"),
            json={"question": "remote work policy", "role": "user"},
        )
        assert ask_public.status_code == 200
        assert ask_public.json()["insufficient_context"] is False
        assert ask_public.json()["citations"][0]["filename"] == "remote.txt"

        # User cannot query admin-only doc -> exact fallback
        ask_secret = client.post(
            "/ask",
            headers=_headers("user"),
            json={"question": "executive payroll bonus", "role": "user"},
        )
        assert ask_secret.status_code == 200
        assert ask_secret.json()["answer"] == INSUFFICIENT_CONTEXT_MESSAGE
        assert ask_secret.json()["citations"] == []

        # User cannot delete
        forbidden_del = client.delete(f"/documents/{doc_id}", headers=_headers("user"))
        assert forbidden_del.status_code == 403

        # Admin deletes public document -> vectors removed -> fallback returned
        del_res = client.delete(f"/documents/{doc_id}", headers=_headers("admin"))
        assert del_res.status_code == 200
        assert del_res.json()["deleted"] is True

        ask_after_del = client.post(
            "/ask",
            headers=_headers("user"),
            json={"question": "remote work policy", "role": "user"},
        )
        assert ask_after_del.status_code == 200
        assert ask_after_del.json()["answer"] == INSUFFICIENT_CONTEXT_MESSAGE

        # Deleting missing document returns 404
        missing_del = client.delete(f"/documents/{doc_id}", headers=_headers("admin"))
        assert missing_del.status_code == 404

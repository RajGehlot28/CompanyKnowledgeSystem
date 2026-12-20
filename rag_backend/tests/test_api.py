"""End-to-end API tests covering auth, department ACLs, live PATCH metadata, upload, Q&A, and deletion."""

from fastapi.testclient import TestClient

from app.config import INSUFFICIENT_CONTEXT_MESSAGE
from app.main import create_app
from tests.conftest import (
    TEST_INTERNAL_KEY,
    RecordingLLMProvider,
    make_memory_store,
)


def _headers(role: str, allowed_roles: str | None = None, api_key: str = TEST_INTERNAL_KEY) -> dict[str, str]:
    headers = {"X-Internal-API-Key": api_key, "X-User-Role": role}
    if allowed_roles is not None:
        headers["X-Allowed-Roles"] = allowed_roles
    return headers


def test_full_v2_acl_workflow_and_live_metadata_patch(test_settings, fake_embeddings):
    store = make_memory_store()
    llm = RecordingLLMProvider(reply="Remote work is two days per week [remote.txt].")
    app = create_app(
        settings=test_settings,
        embedding_provider=fake_embeddings,
        vector_store=store,
        llm_provider=llm,
    )

    with TestClient(app) as client:
        # Missing internal key rejected
        assert client.get("/documents", headers={"X-User-Role": "admin"}).status_code == 401

        # Non-admin cannot upload
        forbidden_upload = client.post(
            "/documents",
            headers=_headers("user", "all,hr"),
            files=[("files", ("remote.txt", b"Remote work policy.", "text/plain"))],
        )
        assert forbidden_upload.status_code == 403

        # Admin uploads a sales-only document
        sales_res = client.post(
            "/documents",
            headers=_headers("admin"),
            data={
                "department": "sales",
                "sensitivity": "internal",
                "allowed_roles": '["admin","sales"]',
            },
            files=[
                ("files", ("sales_remote.txt", b"Remote work policy allows two days per week.", "text/plain")),
            ],
        )
        assert sales_res.status_code == 200
        doc_id = sales_res.json()["results"][0]["document"]["document_id"]
        assert sales_res.json()["results"][0]["document"]["department"] == "sales"

        # Non-admin spoofing admin in X-Allowed-Roles is rejected
        spoof = client.get("/documents", headers=_headers("user", "admin,hr"))
        assert spoof.status_code == 400

        # HR cannot see or query sales-only document
        assert client.get("/documents", headers=_headers("user", "all,hr")).json()["documents"] == []
        hr_ask = client.post(
            "/ask",
            headers=_headers("user", "all,hr"),
            json={"question": "remote work policy", "role": "user", "allowed_roles": ["all", "hr"]},
        )
        assert hr_ask.status_code == 200
        assert hr_ask.json()["answer"] == INSUFFICIENT_CONTEXT_MESSAGE

        # Sales CAN see and query sales-only document
        assert len(client.get("/documents", headers=_headers("user", "all,sales")).json()["documents"]) == 1
        sales_ask = client.post(
            "/ask",
            headers=_headers("user", "all,sales"),
            json={"question": "remote work policy", "role": "user", "allowed_roles": ["all", "sales"]},
        )
        assert sales_ask.status_code == 200
        assert sales_ask.json()["insufficient_context"] is False

        # Non-admin cannot PATCH metadata
        forbidden_patch = client.patch(
            f"/documents/{doc_id}",
            headers=_headers("user", "all,hr"),
            json={"department": "sales", "sensitivity": "internal", "allowed_roles": ["admin", "all"]},
        )
        assert forbidden_patch.status_code == 403

        # Admin PATCH updates ACL live to include HR -> HR immediately sees & queries it
        patch_res = client.patch(
            f"/documents/{doc_id}",
            headers=_headers("admin"),
            json={"department": "sales", "sensitivity": "public", "allowed_roles": ["admin", "hr", "sales"]},
        )
        assert patch_res.status_code == 200
        assert patch_res.json()["sensitivity"] == "public"
        assert len(client.get("/documents", headers=_headers("user", "all,hr")).json()["documents"]) == 1
        hr_ask_after = client.post(
            "/ask",
            headers=_headers("user", "all,hr"),
            json={"question": "remote work policy", "role": "user", "allowed_roles": ["all", "hr"]},
        )
        assert hr_ask_after.status_code == 200
        assert hr_ask_after.json()["insufficient_context"] is False

        # Delete removes vectors and returns 404 on repeat
        assert client.delete(f"/documents/{doc_id}", headers=_headers("user", "all,hr")).status_code == 403
        assert client.delete(f"/documents/{doc_id}", headers=_headers("admin")).status_code == 200
        assert client.delete(f"/documents/{doc_id}", headers=_headers("admin")).status_code == 404

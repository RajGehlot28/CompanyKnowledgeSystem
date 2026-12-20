"""Tests for the standalone folder ingestion script (ingest.py) with V2 ACL metadata."""

import asyncio
import json

import ingest
from tests.conftest import make_memory_store


def test_ingest_directory_acl_manifest_and_once_only(
    tmp_path, test_settings, fake_embeddings
):
    hr_dir = tmp_path / "all" / "hr"
    sales_dir = tmp_path / "all" / "sales"
    admin_dir = tmp_path / "admin_only" / "legal"
    hr_dir.mkdir(parents=True)
    sales_dir.mkdir(parents=True)
    admin_dir.mkdir(parents=True)

    (hr_dir / "handbook.txt").write_text(
        "Annual leave policy grants twenty vacation days per year.", encoding="utf-8"
    )
    (sales_dir / "pricing.txt").write_text(
        "Enterprise onboarding security policy details.", encoding="utf-8"
    )
    (admin_dir / "nda_notes.txt").write_text(
        "Confidential executive legal compliance guidelines.", encoding="utf-8"
    )
    # Override handbook to company-wide via acl_manifest.json
    (tmp_path / "acl_manifest.json").write_text(
        json.dumps(
            {
                "handbook.txt": {
                    "department": "hr",
                    "sensitivity": "internal",
                    "allowed_roles": ["admin", "all"],
                }
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "README.md").write_text("# Ignore me", encoding="utf-8")
    (hr_dir / ".gitkeep").write_text("", encoding="utf-8")
    (hr_dir / "skip_me.exe").write_bytes(b"binary")

    async def scenario():
        store = make_memory_store()
        try:
            dry = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
                dry_run=True,
            )
            assert dry.uploaded == 0
            assert dry.skipped_unsupported == 1

            first = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
            )
            assert first.uploaded == 3
            assert first.failed == 0

            hr_docs = await store.list_documents(role="user", match_roles=["all", "hr"])
            sales_docs = await store.list_documents(role="user", match_roles=["all", "sales"])
            admin_docs = await store.list_documents(role="admin", match_roles=["admin"])
            assert [d.filename for d in hr_docs] == ["handbook.txt"]
            assert {d.filename for d in sales_docs} == {"handbook.txt", "pricing.txt"}
            assert {d.filename for d in admin_docs} == {"handbook.txt", "pricing.txt", "nda_notes.txt"}

            # Second run skips all three files (once-only SHA-256 hash)
            second = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
            )
            assert second.uploaded == 0
            assert second.skipped_duplicate == 3
        finally:
            await store.close()

    asyncio.run(scenario())


def test_ingest_directory_handles_corrupt_file_without_crashing(
    tmp_path, test_settings, fake_embeddings
):
    docs_dir = tmp_path / "all"
    docs_dir.mkdir()
    (docs_dir / "valid.txt").write_text("Remote work policy is two days per week.", encoding="utf-8")
    (docs_dir / "corrupt.pdf").write_bytes(b"not-really-a-pdf")

    async def scenario():
        store = make_memory_store()
        try:
            summary = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
            )
            assert summary.uploaded == 1
            assert summary.failed == 1
        finally:
            await store.close()

    asyncio.run(scenario())

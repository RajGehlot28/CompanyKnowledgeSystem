"""Tests for the standalone once-only folder ingestion script (ingest.py)."""

import asyncio

import ingest
from tests.conftest import make_memory_store


def test_ingest_directory_once_only_and_role_folders(
    tmp_path, test_settings, fake_embeddings
):
    all_dir = tmp_path / "all" / "hr"
    admin_dir = tmp_path / "admin_only" / "legal"
    all_dir.mkdir(parents=True)
    admin_dir.mkdir(parents=True)

    (all_dir / "leave_policy.txt").write_text(
        "Annual leave policy grants twenty vacation days per year.", encoding="utf-8"
    )
    (admin_dir / "nda_notes.txt").write_text(
        "Confidential executive legal compliance guidelines.", encoding="utf-8"
    )
    # Ignored files
    (tmp_path / "README.md").write_text("# Ignore me", encoding="utf-8")
    (all_dir / ".gitkeep").write_text("", encoding="utf-8")
    (all_dir / "skip_me.exe").write_bytes(b"binary")

    async def scenario():
        store = make_memory_store()
        try:
            # Dry run must not write any documents
            dry = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
                dry_run=True,
            )
            assert dry.uploaded == 0
            assert dry.skipped_unsupported == 1
            assert await store.list_documents(role="admin") == []

            # First real run ingests both documents with inferred roles
            first = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
            )
            assert first.uploaded == 2
            assert first.skipped_duplicate == 0
            assert first.failed == 0

            user_docs = await store.list_documents(role="user")
            admin_docs = await store.list_documents(role="admin")
            assert [d.filename for d in user_docs] == ["leave_policy.txt"]
            assert {d.filename for d in admin_docs} == {"leave_policy.txt", "nda_notes.txt"}

            # Second run skips both files (once-only via SHA-256 hash)
            second = await ingest.ingest_directory(
                root_dir=tmp_path,
                settings=test_settings,
                embedding_provider=fake_embeddings,
                vector_store=store,
            )
            assert second.uploaded == 0
            assert second.skipped_duplicate == 2
            assert second.failed == 0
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

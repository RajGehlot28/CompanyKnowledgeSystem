"""Tests for Qdrant insertion, duplicate detection, department ACL isolation, ACL updates, and deletion."""

import asyncio

import pytest

from app.exceptions import DuplicateDocumentError, VectorStoreError
from app.ingestion_service import IngestionService
from app.retriever import VectorRetriever
from tests.conftest import make_memory_store


def test_insert_retrieve_department_acl_update_and_delete(test_settings, fake_embeddings):
    async def scenario():
        store = make_memory_store()
        try:
            ingestion = IngestionService(test_settings, fake_embeddings, store)
            retriever = VectorRetriever(
                embedding_provider=fake_embeddings,
                vector_store=store,
                top_k=test_settings.top_k,
                min_similarity_score=test_settings.min_similarity_score,
            )

            public_doc = await ingestion.ingest_file(
                "remote_policy.txt",
                b"Remote work policy allows employees two remote work days per week.",
                department="operations",
                allowed_roles=["admin", "all"],
            )
            sales_doc = await ingestion.ingest_file(
                "sales_pricing.txt",
                b"Onboarding bonus health insurance sales details.",
                department="sales",
                allowed_roles=["admin", "sales"],
            )
            admin_doc = await ingestion.ingest_file(
                "executive_payroll.txt",
                b"Confidential executive payroll bonus policy details for leadership.",
                department="executive",
                allowed_roles=["admin"],
            )

            # Duplicate content upload must be rejected
            try:
                await ingestion.ingest_file(
                    "copy_of_policy.txt",
                    b"Remote work policy allows employees two remote work days per week.",
                    allowed_roles=["admin", "all"],
                )
                raise AssertionError("Expected DuplicateDocumentError")
            except DuplicateDocumentError:
                pass

            # Department isolation on listing
            hr_docs = await store.list_documents(role="user", match_roles=["all", "hr"])
            sales_docs = await store.list_documents(role="user", match_roles=["all", "sales"])
            admin_docs = await store.list_documents(role="admin", match_roles=["admin"])
            assert {d.document_id for d in hr_docs} == {public_doc.document_id}
            assert {d.document_id for d in sales_docs} == {public_doc.document_id, sales_doc.document_id}
            assert {d.document_id for d in admin_docs} == {
                public_doc.document_id,
                sales_doc.document_id,
                admin_doc.document_id,
            }

            # HR cannot retrieve sales-only or admin-only chunks
            assert await retriever.retrieve("executive payroll bonus", role="user", match_roles=["all", "hr"]) == []
            assert await retriever.retrieve("onboarding bonus health insurance", role="user", match_roles=["all", "hr"]) == []

            # Sales can retrieve sales-only doc
            sales_hits = await retriever.retrieve("onboarding bonus health insurance", role="user", match_roles=["all", "sales"])
            assert len(sales_hits) == 1
            assert sales_hits[0].document_id == sales_doc.document_id

            # Live ACL metadata update shares sales doc with HR without re-embedding
            updated = await store.update_document_metadata(
                document_id=sales_doc.document_id,
                department="sales",
                allowed_roles=["admin", "hr", "sales"],
            )
            assert updated is not None
            assert set(updated.allowed_roles) == {"admin", "hr", "sales"}
            hr_hits_after = await retriever.retrieve(
                "onboarding bonus health insurance",
                role="user",
                match_roles=["all", "hr"],
            )
            assert len(hr_hits_after) == 1

            # Delete removes associated vectors completely
            deleted = await store.delete_document(public_doc.document_id)
            assert deleted is True
            assert await store.delete_document(public_doc.document_id) is False
            assert await retriever.retrieve("remote work policy", role="admin", match_roles=["admin"]) == []
        finally:
            await store.close()

    asyncio.run(scenario())


def test_failed_upload_leaves_no_chunks_behind(test_settings, fake_embeddings, monkeypatch):
    monkeypatch.setattr("app.qdrant_store._UPSERT_BATCH_SIZE", 1)

    async def scenario():
        store = make_memory_store()
        service = IngestionService(test_settings, fake_embeddings, store)
        text = b"\n\n".join(b"Remote work policy paragraph. " * 7 for _ in range(4))
        real_upsert = store.client.upsert
        calls = 0

        async def fail_on_second_batch(**kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise ConnectionError("qdrant went away")
            return await real_upsert(**kwargs)

        try:
            monkeypatch.setattr(store.client, "upsert", fail_on_second_batch)
            with pytest.raises(VectorStoreError):
                await service.ingest_file("policy.txt", text)
            assert await store.list_documents(role="admin") == []

            monkeypatch.setattr(store.client, "upsert", real_upsert)
            doc = await service.ingest_file("policy.txt", text)
            assert doc.chunk_count > 1
        finally:
            await store.close()

    asyncio.run(scenario())

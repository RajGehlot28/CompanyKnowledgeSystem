"""Tests for Qdrant insertion, duplicate detection, role-filtered retrieval, and deletion."""

import asyncio

from app.exceptions import DuplicateDocumentError
from app.ingestion_service import IngestionService
from app.retriever import VectorRetriever
from tests.conftest import make_memory_store


def test_insert_retrieve_role_filter_and_delete(test_settings, fake_embeddings):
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
                access_level="all",
            )
            admin_doc = await ingestion.ingest_file(
                "executive_payroll.txt",
                b"Confidential executive payroll bonus policy details for leadership.",
                access_level="admin_only",
            )

            # Duplicate content upload must be rejected
            try:
                await ingestion.ingest_file(
                    "copy_of_policy.txt",
                    b"Remote work policy allows employees two remote work days per week.",
                    access_level="all",
                )
                raise AssertionError("Expected DuplicateDocumentError")
            except DuplicateDocumentError:
                pass

            # Listing respects role visibility
            user_docs = await store.list_documents(role="user")
            admin_docs = await store.list_documents(role="admin")
            assert [d.document_id for d in user_docs] == [public_doc.document_id]
            assert {d.document_id for d in admin_docs} == {
                public_doc.document_id,
                admin_doc.document_id,
            }

            # Standard user can retrieve public doc, cannot retrieve admin-only doc
            user_public_hits = await retriever.retrieve("remote work policy", role="user")
            assert len(user_public_hits) == 1
            assert user_public_hits[0].document_id == public_doc.document_id

            user_admin_hits = await retriever.retrieve("executive payroll bonus", role="user")
            assert user_admin_hits == []

            # Admin can retrieve admin-only doc
            admin_hits = await retriever.retrieve("executive payroll bonus", role="admin")
            assert len(admin_hits) == 1
            assert admin_hits[0].document_id == admin_doc.document_id

            # Delete removes associated vectors completely
            deleted = await store.delete_document(public_doc.document_id)
            assert deleted is True
            assert await store.delete_document(public_doc.document_id) is False

            hits_after_delete = await retriever.retrieve("remote work policy", role="admin")
            assert hits_after_delete == []
        finally:
            await store.close()

    asyncio.run(scenario())

# Proposal: data sent to Langfuse, OpenAI and the LLM provider

Status: proposal. Nothing here is switched on yet.

## What leaves our systems today

| Destination | What it receives | When |
| --- | --- | --- |
| LLM provider (Gemini by default) | Question, recent chat history (planner), retrieved chunks | Every question that is not small talk |
| Langfuse | Question, answer, user ID, session ID, sub-questions | Tracing is on |
| Langfuse | Full text of retrieved chunks (`retrieved_context`, `llm_context`) | `CAPTURE_RAG_CONTEXT=true` and `APP_ENV=development` |
| OpenAI | Whatever the Langfuse evaluators read: question, answer and both contexts | The live evaluation rule runs, currently on 100% of development traces |

The main risk: when an admin asks about pay in development, the salary table is stored in Langfuse and then sent to OpenAI by the evaluators. Our own access rules do not apply in either place. The answer text carries the same figures even with context capture off.

## Proposed rules

1. **Use fictional documents wherever context capture is on.** Real documents never go into a development index.
2. **Do not capture admin-only text.** If a chunk's `allowed_roles` is only `admin`, send `[restricted chunk]` with its file name, index and score. If any such chunk was used, replace the answer as well.
3. **Mask before export, in our code.** Emails, phone numbers, bank and card numbers, government IDs and API keys become typed placeholders such as `[EMAIL]`. Apply it to the question, answer, sub-questions and both contexts.
4. **Send a pseudonymous user ID.** Use a keyed hash; keep the key outside Langfuse.
5. **Keep context capture off outside development.** The code already enforces this. Send only chunk IDs, scores and drop reasons there.
6. **Evaluate a sample, not everything.** Exclude traces marked restricted.

## Proposed retention

| Data | Keep for |
| --- | --- |
| Development traces with context | 14 days |
| Staging and production traces without context | 30 days |
| Traces marked restricted | Metadata only, 30 days |
| Chat archive in Postgres | Decision needed from HR and Legal |
| Evaluation results on fictional data | No limit |

Check that the current Langfuse plan supports these periods. If not, a scheduled deletion job is needed. Also confirm the retention and training terms of the Gemini and OpenAI accounts in use, since free and paid tiers can differ.

## Trade-off

Masking restricted chunks means the groundedness and context evaluators cannot judge those answers. Cover them with the golden set, which uses fictional pay data.

## Options and timeline

| | Scope | Realistic time |
| --- | --- | --- |
| Minimum | Rules 1, 2, 5 and a deletion setting in Langfuse | 3 to 5 working days |
| Recommended | All rules, with tests that fail if a restricted figure reaches a span | 2 to 3 weeks |
| Ideal | Recommended, plus a self-hosted or regional trace store, a data processing review and an audit log | 6 to 8 weeks |

These assume the current team of three, each part-time on this work, including review, testing and fixes. The backend and cloud engineer would take on the security engineering and the full-stack engineer the QA. Provider terms and retention periods need someone with legal authority.

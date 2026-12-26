# Langfuse Observability & Live Evaluator Verification (V5)

- **Project:** `enterprise-knowledge-rag` (`cmy1usdd406yzad0e1lpxvfh1`, US Cloud)
- **Environment:** `development`
- **Live Rule:** `RAG answer relevance (live)` (`cmy34pnqq01faad0ewt3pvtai`) — filter `name = rag.ask`, `environment = development`, sampling `100%`
- **Trace Attributes on `rag.ask`:**
  - `input` (`langfuse.trace.input` / `langfuse.observation.input`)
  - `output` (`langfuse.trace.output` / `langfuse.observation.output`)
  - `langfuse.observation.metadata.retrieved_context` *(gated by `CAPTURE_RAG_CONTEXT=true` in `APP_ENV=development`)*
  - `langfuse.observation.metadata.llm_context` *(gated by `CAPTURE_RAG_CONTEXT=true` in `APP_ENV=development`)*

---

## Verified Evaluators & Labels

All 3 categorical LLM-as-a-judge evaluators (`temperature = 0`) and their verdict labels have been tested and marked **Passed**:

### 1. `answer_relevance` (`openai/gpt-4o-mini`)
Reads: `input`, `output`

| Label | Status | Verification Case |
| :--- | :---: | :--- |
| `Relevant` | [x] Passed | `"What are Acme's core collaboration hours and mandatory in-office days?"` / `"Who approves press releases and crisis statements at Acme?"` |
| `Somewhat relevant` | [x] Passed | Partial-answerable query (`"What are the P1 SLA times, and what is the Director base salary minimum?"` as Employee) |
| `Not relevant` | [x] Passed | Off-topic Acme policy sentence (`10 paid sick days`) returned for P1 SLA question (Langfuse Run Test) |
| `Declined` | [x] Passed | Out-of-scope or ACL-blocked query (`"What is the CEO base salary band?"` as Employee / `"Who is Acme's current CEO by full name?"`) |

### 2. `groundedness` (`openai/gpt-4.1-mini`)
Reads: `input`, `llm_context`, `output`

| Label | Status | Verification Case |
| :--- | :---: | :--- |
| `Grounded` | [x] Passed | Facts strictly supported in `llm_context` (`15 minutes`, `4 business hours`, core hours, etc.) |
| `Partially grounded` | [x] Passed | Grounded P1 SLA + ungrounded invented IT Manager name `"Sarah Jenkins"` (Langfuse Run Test) |
| `Ungrounded` | [x] Passed | Unsupported Gold Health premium/deductible figures against unrelated handbook context (Langfuse Run Test) |
| `Declined` | [x] Passed | Standard insufficient-context abstention sentence |
| `Not needed` | [x] Passed | Greeting / meta reply via `rag.meta_reply` (`"Who are you?"`) |

### 3. `context_sufficiency` (`openai/gpt-4.1-mini`)
Reads: `input`, `retrieved_context`, `llm_context`

| Label | Status | Verification Case |
| :--- | :---: | :--- |
| `Sufficient` | [x] Passed | Full needed context present in both `retrieved_context` and `llm_context` |
| `Partly retrieved` | [x] Passed | Half of compound/ACL query retrieved, other half missing |
| `Lost before LLM` | [x] Passed | Needed VP salary chunk present in `retrieved_context` before rerank, missing in `llm_context` |
| `Not retrieved` | [x] Passed | `"(none)"` on out-of-scope or ACL-blocked document queries |
| `Not needed` | [x] Passed | Meta/greeting turns handled by `rag.meta_reply` |

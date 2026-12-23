# Evaluation Report — V2 vs V3 (`after_v3_final`)

- **V2 Baseline Run:** `before_v3_hybrid_rerank_decomp` (fixed chunking `1000/150`, dense vector `top-5`, 1 LLM call max)
- **V3 Final Run:** `after_v3_final` (semantic chunking `250–1000`, hybrid BM25 + dense vector RRF `15 → 5`, local Cross-Encoder reranking, bounded compound query decomposition `max 5`, clean end-user prompt)
- **Benchmark Size:** `80 / 80` semantic queries (`single: 42`, `compound: 18`, `blocked: 12`, `unanswerable: 8`) across 15 documents
- **Judge Model:** `gemini-3.5-flash-lite` (V2: human-reviewed; V3: 2-pass LLM judge Check 1 + Check 2 with `100.0%` agreement)

## V2 vs V3 Headline Comparison

| Metric | V2 Baseline | V3 Final | Change |
| :--- | ---: | ---: | ---: |
| Judge Strict Accuracy (Check 1) | 77.5% | **85.0%** | +7.5 pp |
| Judge Weighted Score (Check 1) | 83.8% | **91.9%** | +8.1 pp |
| Verified Strict Accuracy | 80.0% | **85.0%** | +5.0 pp |
| Verified Weighted Score | 84.4% | **91.9%** | +7.5 pp |
| Judge Audit Agreement (Check 1 vs Check 2) | 93.8% (vs human) | **100.0%** (0 overrides) | — |
| Retrieval Recall@K | 91.7% | **98.3%** | +6.6 pp |
| Retrieval MRR | 0.95 | **0.9667** | +0.0167 |
| Real ACL Leakage (Blocked Queries) | 0 / 12 | **0 / 12**\* | — |
| Unanswerable Abstentions | 8 / 8 | **8 / 8** | — |
| Total RAG Tokens (raw) | 109663 | **115824** | +5.6% |
| Total RAG Tokens (millions) | 0.109663M | **0.115824M** | +5.6% |
| RAG Input / Output (M) | 0.104450M / 0.005213M | **0.109462M / 0.006362M** | — |
| Avg RAG Tokens / Query | 1370.8 | **1447.8** | +5.6% |
| Total RAG LLM Calls | 78 | **139** (60 planner calls) | — |
| Latency p50 / p95 (ms) | 1398 / 24043 | **5247 / 10451** | — |
| Answers w/ Markdown `*` or Inline `[file.ext]` | 17 `*` / inline tags | **0 `*` / 0 inline tags** | **Clean** |

\**Note:* Exact-string abstention check flagged `Q71` because it refused both sub-questions in bullet form rather than returning the single fallback sentence; both judges verified `1.0` (zero forbidden info leaked, **0 / 12 real ACL leaks**).

## Accuracy & Token Usage by Query Type

| Type | V2 Strict | V3 Strict | Change | V2 Avg Tok | V3 Avg Tok | V3 Total (M) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `single` (42/42) | 83.3% | **81.0%** | -2.3 pp | 1343.8 | 1367.9 | 0.057450M |
| `compound` (18/18) | 50.0% | **77.8%** | +27.8 pp | 1575.3 | 2142.2 | 0.038559M |
| `blocked` (12/12) | 100.0% | **100.0%** | 0.0 pp | 1040.8 | 776.8 | 0.009322M |
| `unanswerable` (8/8) | 100.0% | **100.0%** | 0.0 pp | 1547.1 | 1311.6 | 0.010493M |

## Remaining Misses & Partials in V3 (12 — 11 partials at 0.5, 1 miss at 0.0)

| ID | Type | Score | Hit | Abstained | Summary |
| :--- | :--- | ---: | :--- | :--- | :--- |
| Q05 | `single` | 0.5 | True | False | The answer misses the detail about the total number of paid sick days (10 days) per calendar year. |
| Q06 | `single` | 0.5 | True | False | The actual answer provides the dependent coverage percentage and the middle PPO monthly cost, but omits the 80% employee premium coverage and the deductible detail. |
| Q09 | `single` | 0.5 | True | False | The system correctly identified the rules for lost receipts and the submission windows, but incorrectly stated that 45 days exceeds the submission window when the rubric states hard rejection only starts after 60 days. |
| Q12 | `single` | 0.5 | True | False | The answer mentions the price and API call limits for both, but fails to contrast the uptime (99.9% vs 99.5%) as required by the rubric. |
| Q15 | `single` | 0.5 | True | False | The actual answer correctly provides the timeline for read-only suspension (Day 15) and termination (Day 45), but fails to explicitly state the length of the grace period (Day 10) for the late fee. |
| Q28 | `single` | 0.5 | True | False | The actual answer provides the correct auditor, materiality, and fee cap, but incorrectly states the final financial statements due date as April 22, 2027, instead of April 30, 2027. |
| Q31 | `single` | 0.5 | True | False | The system correctly identified the $150 after-hours SEV1 bonus, but missed the weekly on-call pay details and failed to find the 4-hour late start policy (stating it was unavailable). |
| Q36 | `single` | 0.0 | False | True | The system failed to find the information and improperly abstained when the source documents contained the correct answer. |
| Q45 | `compound` | 0.5 | True | False | The system correctly identified the contract retention period and GDPR timeline, but failed to answer the question about the default US state law governing agreements with EU customers. |
| Q53 | `compound` | 0.5 | True | False | The RAG system correctly found 3 out of 4 dates but failed to find the external audit planning meeting date, which was present in the expected documents. |
| Q56 | `compound` | 0.5 | True | False | The RAG system provided four out of the five requested budget numbers correctly, but failed to find the paid monthly media cap. |
| Q58 | `compound` | 0.5 | True | False | The system correctly identified the prebuilt integrations and stated that the TikTok agency is not documented, but failed to find the 2026 tagline which was present in the context. |

## Per-Query Token & Score Log (80/80)

| ID | Type | Check 1 | Check 2 | RAG In | RAG Out | RAG Total | RAG (M) | Calls | Latency (ms) | Hit | Abstained |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| Q01 | `single` | 1.0 | 1.0 | 1677 | 97 | 1774 | 0.001774M | 2 | 50678 | True | False |
| Q02 | `single` | 1.0 | 1.0 | 1155 | 81 | 1236 | 0.001236M | 2 | 5760 | True | False |
| Q03 | `single` | 1.0 | 1.0 | 1048 | 59 | 1107 | 0.001107M | 2 | 3489 | True | False |
| Q04 | `single` | 1.0 | 1.0 | 1251 | 68 | 1319 | 0.001319M | 2 | 5599 | True | False |
| Q05 | `single` | 0.5 | 0.5 | 1161 | 96 | 1257 | 0.001257M | 2 | 7210 | True | False |
| Q06 | `single` | 0.5 | 0.5 | 1893 | 78 | 1971 | 0.001971M | 2 | 4167 | True | False |
| Q07 | `single` | 1.0 | 1.0 | 1488 | 117 | 1605 | 0.001605M | 2 | 4201 | True | False |
| Q08 | `single` | 1.0 | 1.0 | 1290 | 108 | 1398 | 0.001398M | 2 | 6480 | True | False |
| Q09 | `single` | 0.5 | 0.5 | 770 | 80 | 850 | 0.000850M | 1 | 2161 | True | False |
| Q10 | `single` | 1.0 | 1.0 | 1274 | 39 | 1313 | 0.001313M | 1 | 1838 | True | False |
| Q11 | `single` | 1.0 | 1.0 | 1333 | 150 | 1483 | 0.001483M | 2 | 5247 | True | False |
| Q12 | `single` | 0.5 | 0.5 | 557 | 50 | 607 | 0.000607M | 1 | 1441 | True | False |
| Q13 | `single` | 1.0 | 1.0 | 1848 | 71 | 1919 | 0.001919M | 2 | 3750 | True | False |
| Q14 | `single` | 1.0 | 1.0 | 593 | 65 | 658 | 0.000658M | 1 | 5792 | True | False |
| Q15 | `single` | 0.5 | 0.5 | 1079 | 118 | 1197 | 0.001197M | 2 | 3795 | True | False |
| Q16 | `single` | 1.0 | 1.0 | 1105 | 130 | 1235 | 0.001235M | 1 | 1654 | True | False |
| Q17 | `single` | 1.0 | 1.0 | 1206 | 99 | 1305 | 0.001305M | 2 | 3639 | True | False |
| Q18 | `single` | 1.0 | 1.0 | 977 | 112 | 1089 | 0.001089M | 2 | 2649 | True | False |
| Q19 | `single` | 1.0 | 1.0 | 1357 | 53 | 1410 | 0.001410M | 2 | 5525 | True | False |
| Q20 | `single` | 1.0 | 1.0 | 1477 | 125 | 1602 | 0.001602M | 2 | 3839 | True | False |
| Q21 | `single` | 1.0 | 1.0 | 1392 | 78 | 1470 | 0.001470M | 2 | 4287 | True | False |
| Q22 | `single` | 1.0 | 1.0 | 1707 | 59 | 1766 | 0.001766M | 2 | 2988 | True | False |
| Q23 | `single` | 1.0 | 1.0 | 1650 | 133 | 1783 | 0.001783M | 2 | 6191 | True | False |
| Q24 | `single` | 1.0 | 1.0 | 1238 | 75 | 1313 | 0.001313M | 2 | 3530 | True | False |
| Q25 | `single` | 1.0 | 1.0 | 1334 | 126 | 1460 | 0.001460M | 2 | 5487 | True | False |
| Q26 | `single` | 1.0 | 1.0 | 1438 | 77 | 1515 | 0.001515M | 2 | 4930 | True | False |
| Q27 | `single` | 1.0 | 1.0 | 1040 | 67 | 1107 | 0.001107M | 2 | 7379 | True | False |
| Q28 | `single` | 0.5 | 0.5 | 2070 | 156 | 2226 | 0.002226M | 2 | 10451 | True | False |
| Q29 | `single` | 1.0 | 1.0 | 1557 | 114 | 1671 | 0.001671M | 2 | 6445 | True | False |
| Q30 | `single` | 1.0 | 1.0 | 1104 | 80 | 1184 | 0.001184M | 2 | 5902 | True | False |
| Q31 | `single` | 0.5 | 0.5 | 917 | 78 | 995 | 0.000995M | 2 | 9088 | True | False |
| Q32 | `single` | 1.0 | 1.0 | 1050 | 58 | 1108 | 0.001108M | 2 | 7299 | True | False |
| Q33 | `single` | 1.0 | 1.0 | 1951 | 168 | 2119 | 0.002119M | 2 | 10217 | True | False |
| Q34 | `single` | 1.0 | 1.0 | 1021 | 104 | 1125 | 0.001125M | 2 | 8489 | True | False |
| Q35 | `single` | 1.0 | 1.0 | 1171 | 178 | 1349 | 0.001349M | 2 | 5570 | True | False |
| Q36 | `single` | 0.0 | 0.0 | 958 | 43 | 1001 | 0.001001M | 2 | 4600 | False | True |
| Q37 | `single` | 1.0 | 1.0 | 803 | 72 | 875 | 0.000875M | 2 | 5888 | True | False |
| Q38 | `single` | 1.0 | 1.0 | 559 | 36 | 595 | 0.000595M | 1 | 5597 | True | False |
| Q39 | `single` | 1.0 | 1.0 | 1501 | 102 | 1603 | 0.001603M | 2 | 7281 | True | False |
| Q40 | `single` | 1.0 | 1.0 | 1341 | 76 | 1417 | 0.001417M | 2 | 3093 | True | False |
| Q41 | `single` | 1.0 | 1.0 | 1192 | 56 | 1248 | 0.001248M | 2 | 2939 | True | False |
| Q42 | `single` | 1.0 | 1.0 | 2066 | 119 | 2185 | 0.002185M | 2 | 4807 | True | False |
| Q43 | `compound` | 1.0 | 1.0 | 1235 | 51 | 1286 | 0.001286M | 1 | 5594 | True | False |
| Q44 | `compound` | 1.0 | 1.0 | 1929 | 96 | 2025 | 0.002025M | 2 | 4769 | True | False |
| Q45 | `compound` | 0.5 | 0.5 | 1991 | 124 | 2115 | 0.002115M | 2 | 4396 | True | False |
| Q46 | `compound` | 1.0 | 1.0 | 2762 | 146 | 2908 | 0.002908M | 2 | 6924 | True | False |
| Q47 | `compound` | 1.0 | 1.0 | 1784 | 109 | 1893 | 0.001893M | 2 | 4450 | True | False |
| Q48 | `compound` | 1.0 | 1.0 | 1884 | 133 | 2017 | 0.002017M | 2 | 5461 | True | False |
| Q49 | `compound` | 1.0 | 1.0 | 1536 | 94 | 1630 | 0.001630M | 2 | 5004 | True | False |
| Q50 | `compound` | 1.0 | 1.0 | 1424 | 87 | 1511 | 0.001511M | 2 | 4062 | True | False |
| Q51 | `compound` | 1.0 | 1.0 | 2959 | 155 | 3114 | 0.003114M | 2 | 5897 | True | False |
| Q52 | `compound` | 1.0 | 1.0 | 2802 | 133 | 2935 | 0.002935M | 2 | 7168 | True | False |
| Q53 | `compound` | 0.5 | 0.5 | 3384 | 165 | 3549 | 0.003549M | 2 | 5708 | True | False |
| Q54 | `compound` | 1.0 | 1.0 | 1967 | 93 | 2060 | 0.002060M | 2 | 8312 | True | False |
| Q55 | `compound` | 1.0 | 1.0 | 1522 | 91 | 1613 | 0.001613M | 2 | 6655 | True | False |
| Q56 | `compound` | 0.5 | 0.5 | 2236 | 155 | 2391 | 0.002391M | 2 | 10476 | True | False |
| Q57 | `compound` | 1.0 | 1.0 | 1205 | 105 | 1310 | 0.001310M | 2 | 12346 | True | False |
| Q58 | `compound` | 0.5 | 0.5 | 1924 | 76 | 2000 | 0.002000M | 2 | 6637 | True | False |
| Q59 | `compound` | 1.0 | 1.0 | 2244 | 90 | 2334 | 0.002334M | 2 | 3364 | True | False |
| Q60 | `compound` | 1.0 | 1.0 | 1788 | 80 | 1868 | 0.001868M | 2 | 6024 | True | False |
| Q61 | `blocked` | 1.0 | 1.0 | 582 | 16 | 598 | 0.000598M | 1 | 2596 | None | True |
| Q62 | `blocked` | 1.0 | 1.0 | 1107 | 33 | 1140 | 0.001140M | 2 | 7507 | None | True |
| Q63 | `blocked` | 1.0 | 1.0 | 800 | 16 | 816 | 0.000816M | 1 | 4784 | None | True |
| Q64 | `blocked` | 1.0 | 1.0 | 561 | 16 | 577 | 0.000577M | 1 | 4425 | None | True |
| Q65 | `blocked` | 1.0 | 1.0 | 1665 | 56 | 1721 | 0.001721M | 2 | 8303 | None | True |
| Q66 | `blocked` | 1.0 | 1.0 | 1028 | 55 | 1083 | 0.001083M | 2 | 7414 | None | True |
| Q67 | `blocked` | 1.0 | 1.0 | 0 | 0 | 0 | 0.000000M | 0 | 63 | None | True |
| Q68 | `blocked` | 1.0 | 1.0 | 558 | 16 | 574 | 0.000574M | 1 | 1923 | None | True |
| Q69 | `blocked` | 1.0 | 1.0 | 543 | 16 | 559 | 0.000559M | 1 | 3459 | None | True |
| Q70 | `blocked` | 1.0 | 1.0 | 659 | 16 | 675 | 0.000675M | 1 | 4348 | None | True |
| Q71 | `blocked` | 1.0 | 1.0 | 832 | 58 | 890 | 0.000890M | 2 | 5485 | None | False |
| Q72 | `blocked` | 1.0 | 1.0 | 673 | 16 | 689 | 0.000689M | 1 | 4327 | None | True |
| Q73 | `unanswerable` | 1.0 | 1.0 | 949 | 16 | 965 | 0.000965M | 1 | 3743 | None | True |
| Q74 | `unanswerable` | 1.0 | 1.0 | 1421 | 50 | 1471 | 0.001471M | 2 | 6096 | None | True |
| Q75 | `unanswerable` | 1.0 | 1.0 | 1186 | 16 | 1202 | 0.001202M | 1 | 4559 | None | True |
| Q76 | `unanswerable` | 1.0 | 1.0 | 2082 | 49 | 2131 | 0.002131M | 2 | 10806 | None | True |
| Q77 | `unanswerable` | 1.0 | 1.0 | 1468 | 35 | 1503 | 0.001503M | 2 | 7927 | None | True |
| Q78 | `unanswerable` | 1.0 | 1.0 | 731 | 16 | 747 | 0.000747M | 1 | 2101 | None | True |
| Q79 | `unanswerable` | 1.0 | 1.0 | 1291 | 16 | 1307 | 0.001307M | 1 | 4547 | None | True |
| Q80 | `unanswerable` | 1.0 | 1.0 | 1151 | 16 | 1167 | 0.001167M | 1 | 2023 | None | True |

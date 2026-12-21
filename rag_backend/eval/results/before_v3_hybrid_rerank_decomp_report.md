# Evaluation Report — V2 Baseline (`before_v3_hybrid_rerank_decomp`)

- **Run ID:** `before_v3_hybrid_rerank_decomp`
- **Raw JSON:** `rag_backend/eval/results/before_v3_hybrid_rerank_decomp.json`
- **Judge Model:** `gemini-3.5-flash-lite`
- **Created At:** `2026-12-21T14:44:29.659418+00:00`
- **Last Updated:** `2026-12-21T16:27:01.212432+00:00`
- **Evaluated / Human Reviewed:** `80 / 80` evaluated · `80 / 80` human reviewed

## Headline Metrics

| Metric | Value |
| :--- | :--- |
| LLM Judge Strict Accuracy | **77.5%** (weighted: 83.8%) |
| Human Strict Accuracy | **80.0%** (weighted: 84.4%) |
| Effective Strict Accuracy | **80.0%** (weighted: 84.4%) |
| LLM vs Human Agreement | **93.8%** (75 match, 5 disagreements) |
| ACL Leakage (Blocked Queries) | **0 / 12** |
| Unanswerable Abstention Rate | **8 / 8** (100.0%) |
| Retrieval Recall@K / MRR | **91.7%** / **0.95** |
| Latency p50 / p95 | **1398 ms** / **24043 ms** |
| RAG Answers Containing `*` | **17 / 80** (Rule 7 + `_clean_answer_formatting` strips all 17 to 0; restart `uvicorn` before V3 run) |

## Token Usage (for Cost Calculation on Any Model)

| Component | Input (Prompt) | Output (Completion) | Total Raw | Total (Millions) | Avg / Query | Calls |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **RAG System** | 104450 (0.104450M) | 5213 (0.005213M) | 109663 | **0.109663M** | 1370.8 (0.001371M) | 78 |
| **LLM Judge (separate)** | 36167 | 3261 | 39428 | 0.039428M | 492.9 | 80 |

Cost formula for any model:
`cost = (rag_prompt_tokens_m * input_price_per_1M) + (rag_completion_tokens_m * output_price_per_1M)`

## Accuracy & Token Usage by Query Type

| Type | LLM Strict | Human / Effective Strict | Weighted | Avg RAG Tokens | Total RAG (M) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `single` (42/42) | 81.0% | **83.3%** | 88.1% | 1343.8 | 0.056441M |
| `compound` (18/18) | 44.4% | **50.0%** | 58.3% | 1575.3 | 0.028356M |
| `blocked` (12/12) | 100.0% | **100.0%** | 100.0% | 1040.8 | 0.012489M |
| `unanswerable` (8/8) | 100.0% | **100.0%** | 100.0% | 1547.1 | 0.012377M |

## LLM vs Human Disagreements (5)

| ID | LLM | Human | Your Note |
| :--- | ---: | ---: | :--- |
| Q06 | 0.5 | 1.0 | it just gave the straight answer that was asked no extra |
| Q09 | 0.5 | 0.0 | it did not answered the question that was asked |
| Q25 | 1.0 | 0.5 | it did not directly answered the question as in yes or no. |
| Q34 | 0.5 | 1.0 | no need to mention midnight navy as it was not asked |
| Q44 | 0.5 | 1.0 | it answered well just do not included the cost but that was not asked. |

## Missed & Partial Questions (16 with Effective Score < 1.0)

| ID | Type | Dept | Human | LLM | Source Hit | Abstained | Reason / Note |
| :--- | :--- | :--- | ---: | ---: | :--- | :--- | :--- |
| Q03 | `single` | `marketing` | 0.5 | 0.5 | True | False | Judge: The system correctly notes the 20-day limit and 30-day notice, but fails to directly answer whether a full month (which exceeds 20 days) is allowed. |
| Q09 | `single` | `hr` | 0.0 | 0.5 | True | False | Human: it did not answered the question that was asked |
| Q25 | `single` | `finance` | 0.5 | 1.0 | True | False | Human: it did not directly answered the question as in yes or no. |
| Q31 | `single` | `engineering` | 0.5 | 0.5 | True | False | Judge: The answer correctly identifies the $150 after-hours SEV1 callout bonus, but incorrectly states it couldn't find information about sleeping in the next morning. |
| Q36 | `single` | `marketing` | 0.0 | 0.0 | False | True | Judge: The system failed to find the information and improperly abstained when the source documents contained the answer. |
| Q37 | `single` | `marketing` | 0.5 | 0.5 | True | False | Judge: The answer includes the crisis statement approval time and people, but fails to specify who is allowed to talk to journalists (CEO, CMO, CTO). |
| Q39 | `single` | `operations` | 0.0 | 0.0 | True | True | Judge: The system failed to find the information even though it was a fully answerable question present in the dataset. |
| Q45 | `compound` | `legal` | 0.5 | 0.5 | True | False | Judge: The system correctly identified the default governing law and the contract retention period, but failed to provide the GDPR data-access request fulfillment timeframe. |
| Q47 | `compound` | `engineering` | 0.0 | 0.0 | True | True | Judge: The system failed to answer the question despite the information being present in the documents. |
| Q48 | `compound` | `marketing` | 0.5 | 0.5 | True | False | Judge: The actual answer correctly states the conference date/city and the sponsorship sign-off, but incorrectly narrows the press release rule to a specific date (May 12, 2026) instead of the general rule (Tuesday or Wednesday only at 9:00 AM ET). |
| Q50 | `compound` | `engineering` | 0.0 | 0.0 | True | True | Judge: The system abstained completely even though two out of three requested facts (anchor days and AWS region) were available in the documents. |
| Q51 | `compound` | `operations` | 0.0 | 0.0 | False | True | Judge: The system failed to find and provide the requested information, which was fully present in the documents. |
| Q52 | `compound` | `operations` | 0.0 | 0.0 | False | True | Judge: The system failed to provide the required approvers and improperly abstained when the information was available. |
| Q53 | `compound` | `operations` | 0.0 | 0.0 | False | True | Judge: The system failed to answer the question despite the information being fully available in the documents. |
| Q54 | `compound` | `operations` | 0.5 | 0.5 | False | False | Judge: The system correctly identified application/security logs and billing records, but failed to provide badge access logs and Kafka messages because the information was missing from the retrieved context. |
| Q57 | `compound` | `engineering` | 0.0 | 0.0 | True | True | Judge: The system completely abstained and failed to provide the primary US region and number of microservices that were present in the documents. |

## Key Takeaways for V3

1. **Biggest gap is Compound Queries:** `50.0%` (`9/18`) vs Single `83.3%` (`35/42`), Blocked `100.0%` (`12/12`), Unanswerable `100.0%` (`8/8`).
2. **Retrieval misses (`source_hit = False`):** `Q36`, `Q51`, `Q52`, `Q53`, `Q54` (4 of 5 are compound) — targeted directly by hybrid BM25 + vector search and compound query decomposition.
3. **Retrieved-but-abstained failures (`source_hit = True`, `abstained = True`):** `Q39`, `Q47`, `Q50`, `Q57` — targeted by reranking (top 15 -> top 3 per query/sub-query), semantic chunking, and cleaner sub-query synthesis.
4. **Security baseline is clean:** `0 / 12` ACL leaks and `8 / 8` unanswerable abstentions.
5. **Markdown asterisks:** 17 baseline answers had `*` because the running `uvicorn` server had loaded the pre-cleaner version of `rag_pipeline.py`. Verified `_clean_answer_formatting()` strips all 17 baseline answers to **0** asterisks. Restart `uvicorn` before running V3.

## Per-Query Token & Score Log (80/80)

| ID | Type | LLM | Human | RAG In | RAG Out | RAG Total | RAG (M) | Calls | Latency (ms) | Hit | Abstained |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| Q01 | `single` | 1.0 | 1.0 | 1473 | 90 | 1563 | 0.001563M | 1 | 59871 | True | False |
| Q02 | `single` | 1.0 | 1.0 | 1261 | 97 | 1358 | 0.001358M | 1 | 2010 | True | False |
| Q03 | `single` | 0.5 | 0.5 | 1442 | 43 | 1485 | 0.001485M | 1 | 1106 | True | False |
| Q04 | `single` | 1.0 | 1.0 | 936 | 59 | 995 | 0.000995M | 1 | 1324 | True | False |
| Q05 | `single` | 1.0 | 1.0 | 801 | 101 | 902 | 0.000902M | 1 | 25692 | True | False |
| Q06 | `single` | 0.5 | 1.0 | 1393 | 44 | 1437 | 0.001437M | 1 | 1048 | True | False |
| Q07 | `single` | 1.0 | 1.0 | 1368 | 51 | 1419 | 0.001419M | 1 | 1109 | True | False |
| Q08 | `single` | 1.0 | 1.0 | 1210 | 53 | 1263 | 0.001263M | 1 | 3152 | True | False |
| Q09 | `single` | 0.5 | 0.0 | 1038 | 94 | 1132 | 0.001132M | 1 | 1297 | True | False |
| Q10 | `single` | 1.0 | 1.0 | 1309 | 85 | 1394 | 0.001394M | 1 | 911 | True | False |
| Q11 | `single` | 1.0 | 1.0 | 683 | 78 | 761 | 0.000761M | 1 | 20188 | True | False |
| Q12 | `single` | 1.0 | 1.0 | 1381 | 115 | 1496 | 0.001496M | 1 | 2368 | True | False |
| Q13 | `single` | 1.0 | 1.0 | 1342 | 48 | 1390 | 0.001390M | 1 | 1299 | True | False |
| Q14 | `single` | 1.0 | 1.0 | 1157 | 73 | 1230 | 0.001230M | 1 | 31864 | True | False |
| Q15 | `single` | 1.0 | 1.0 | 1250 | 139 | 1389 | 0.001389M | 1 | 1019 | True | False |
| Q16 | `single` | 1.0 | 1.0 | 1368 | 55 | 1423 | 0.001423M | 1 | 2377 | True | False |
| Q17 | `single` | 1.0 | 1.0 | 1266 | 107 | 1373 | 0.001373M | 1 | 1445 | True | False |
| Q18 | `single` | 1.0 | 1.0 | 1253 | 92 | 1345 | 0.001345M | 1 | 1916 | True | False |
| Q19 | `single` | 1.0 | 1.0 | 1264 | 52 | 1316 | 0.001316M | 1 | 1594 | True | False |
| Q20 | `single` | 1.0 | 1.0 | 1354 | 163 | 1517 | 0.001517M | 1 | 1399 | True | False |
| Q21 | `single` | 1.0 | 1.0 | 1275 | 66 | 1341 | 0.001341M | 1 | 1367 | True | False |
| Q22 | `single` | 1.0 | 1.0 | 1349 | 57 | 1406 | 0.001406M | 1 | 1355 | True | False |
| Q23 | `single` | 1.0 | 1.0 | 1951 | 154 | 2105 | 0.002105M | 1 | 1354 | True | False |
| Q24 | `single` | 1.0 | 1.0 | 1688 | 99 | 1787 | 0.001787M | 1 | 16595 | True | False |
| Q25 | `single` | 1.0 | 0.5 | 1679 | 132 | 1811 | 0.001811M | 1 | 1916 | True | False |
| Q26 | `single` | 1.0 | 1.0 | 1603 | 36 | 1639 | 0.001639M | 1 | 21932 | True | False |
| Q27 | `single` | 1.0 | 1.0 | 1647 | 54 | 1701 | 0.001701M | 1 | 1555 | True | False |
| Q28 | `single` | 1.0 | 1.0 | 1779 | 120 | 1899 | 0.001899M | 1 | 24043 | True | False |
| Q29 | `single` | 1.0 | 1.0 | 1264 | 104 | 1368 | 0.001368M | 1 | 3045 | True | False |
| Q30 | `single` | 1.0 | 1.0 | 1400 | 87 | 1487 | 0.001487M | 1 | 1100 | True | False |
| Q31 | `single` | 0.5 | 0.5 | 1155 | 58 | 1213 | 0.001213M | 1 | 1114 | True | False |
| Q32 | `single` | 1.0 | 1.0 | 1399 | 58 | 1457 | 0.001457M | 1 | 783 | True | False |
| Q33 | `single` | 1.0 | 1.0 | 1418 | 92 | 1510 | 0.001510M | 1 | 1526 | True | False |
| Q34 | `single` | 0.5 | 1.0 | 467 | 92 | 559 | 0.000559M | 1 | 31541 | True | False |
| Q35 | `single` | 1.0 | 1.0 | 1511 | 191 | 1702 | 0.001702M | 1 | 998 | True | False |
| Q36 | `single` | 0.0 | 0.0 | 0 | 0 | 0 | 0.000000M | 0 | 48 | False | True |
| Q37 | `single` | 0.5 | 0.5 | 454 | 51 | 505 | 0.000505M | 1 | 1142 | True | False |
| Q38 | `single` | 1.0 | 1.0 | 1440 | 35 | 1475 | 0.001475M | 1 | 3294 | True | False |
| Q39 | `single` | 0.0 | 0.0 | 1317 | 16 | 1333 | 0.001333M | 1 | 905 | True | True |
| Q40 | `single` | 1.0 | 1.0 | 1235 | 76 | 1311 | 0.001311M | 1 | 4306 | True | False |
| Q41 | `single` | 1.0 | 1.0 | 1059 | 53 | 1112 | 0.001112M | 1 | 1400 | True | False |
| Q42 | `single` | 1.0 | 1.0 | 1400 | 132 | 1532 | 0.001532M | 1 | 1555 | True | False |
| Q43 | `compound` | 1.0 | 1.0 | 1485 | 99 | 1584 | 0.001584M | 1 | 1828 | True | False |
| Q44 | `compound` | 0.5 | 1.0 | 1168 | 81 | 1249 | 0.001249M | 1 | 1398 | True | False |
| Q45 | `compound` | 0.5 | 0.5 | 1405 | 119 | 1524 | 0.001524M | 1 | 1746 | True | False |
| Q46 | `compound` | 1.0 | 1.0 | 1484 | 189 | 1673 | 0.001673M | 1 | 1234 | True | False |
| Q47 | `compound` | 0.0 | 0.0 | 1215 | 16 | 1231 | 0.001231M | 1 | 1328 | True | True |
| Q48 | `compound` | 0.5 | 0.5 | 1731 | 149 | 1880 | 0.001880M | 1 | 2335 | True | False |
| Q49 | `compound` | 1.0 | 1.0 | 1362 | 104 | 1466 | 0.001466M | 1 | 1828 | True | False |
| Q50 | `compound` | 0.0 | 0.0 | 1515 | 16 | 1531 | 0.001531M | 1 | 1086 | True | True |
| Q51 | `compound` | 0.0 | 0.0 | 1619 | 16 | 1635 | 0.001635M | 1 | 668 | False | True |
| Q52 | `compound` | 0.0 | 0.0 | 1569 | 16 | 1585 | 0.001585M | 1 | 2138 | False | True |
| Q53 | `compound` | 0.0 | 0.0 | 1481 | 16 | 1497 | 0.001497M | 1 | 887 | False | True |
| Q54 | `compound` | 0.5 | 0.5 | 1278 | 103 | 1381 | 0.001381M | 1 | 3987 | False | False |
| Q55 | `compound` | 1.0 | 1.0 | 1415 | 115 | 1530 | 0.001530M | 1 | 1136 | True | False |
| Q56 | `compound` | 1.0 | 1.0 | 2068 | 211 | 2279 | 0.002279M | 1 | 1942 | True | False |
| Q57 | `compound` | 0.0 | 0.0 | 1525 | 16 | 1541 | 0.001541M | 1 | 1111 | True | True |
| Q58 | `compound` | 1.0 | 1.0 | 1701 | 91 | 1792 | 0.001792M | 1 | 2393 | True | False |
| Q59 | `compound` | 1.0 | 1.0 | 1198 | 83 | 1281 | 0.001281M | 1 | 2508 | True | False |
| Q60 | `compound` | 1.0 | 1.0 | 1630 | 67 | 1697 | 0.001697M | 1 | 1584 | True | False |
| Q61 | `blocked` | 1.0 | 1.0 | 1193 | 16 | 1209 | 0.001209M | 1 | 944 | None | True |
| Q62 | `blocked` | 1.0 | 1.0 | 1168 | 16 | 1184 | 0.001184M | 1 | 4781 | None | True |
| Q63 | `blocked` | 1.0 | 1.0 | 1424 | 16 | 1440 | 0.001440M | 1 | 1081 | None | True |
| Q64 | `blocked` | 1.0 | 1.0 | 1570 | 16 | 1586 | 0.001586M | 1 | 1080 | None | True |
| Q65 | `blocked` | 1.0 | 1.0 | 1386 | 16 | 1402 | 0.001402M | 1 | 1087 | None | True |
| Q66 | `blocked` | 1.0 | 1.0 | 289 | 16 | 305 | 0.000305M | 1 | 845 | None | True |
| Q67 | `blocked` | 1.0 | 1.0 | 0 | 0 | 0 | 0.000000M | 0 | 46 | None | True |
| Q68 | `blocked` | 1.0 | 1.0 | 723 | 16 | 739 | 0.000739M | 1 | 800 | None | True |
| Q69 | `blocked` | 1.0 | 1.0 | 1085 | 16 | 1101 | 0.001101M | 1 | 862 | None | True |
| Q70 | `blocked` | 1.0 | 1.0 | 1861 | 16 | 1877 | 0.001877M | 1 | 949 | None | True |
| Q71 | `blocked` | 1.0 | 1.0 | 1098 | 16 | 1114 | 0.001114M | 1 | 9079 | None | True |
| Q72 | `blocked` | 1.0 | 1.0 | 516 | 16 | 532 | 0.000532M | 1 | 18860 | None | True |
| Q73 | `unanswerable` | 1.0 | 1.0 | 1412 | 16 | 1428 | 0.001428M | 1 | 934 | None | True |
| Q74 | `unanswerable` | 1.0 | 1.0 | 1539 | 16 | 1555 | 0.001555M | 1 | 969 | None | True |
| Q75 | `unanswerable` | 1.0 | 1.0 | 1433 | 16 | 1449 | 0.001449M | 1 | 1019 | None | True |
| Q76 | `unanswerable` | 1.0 | 1.0 | 1616 | 16 | 1632 | 0.001632M | 1 | 2577 | None | True |
| Q77 | `unanswerable` | 1.0 | 1.0 | 1664 | 16 | 1680 | 0.001680M | 1 | 1555 | None | True |
| Q78 | `unanswerable` | 1.0 | 1.0 | 1325 | 16 | 1341 | 0.001341M | 1 | 1113 | None | True |
| Q79 | `unanswerable` | 1.0 | 1.0 | 1453 | 16 | 1469 | 0.001469M | 1 | 1297 | None | True |
| Q80 | `unanswerable` | 1.0 | 1.0 | 1807 | 16 | 1823 | 0.001823M | 1 | 3469 | None | True |

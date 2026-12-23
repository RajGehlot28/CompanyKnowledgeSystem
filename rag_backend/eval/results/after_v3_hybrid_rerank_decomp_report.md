# Evaluation Report — V3 Advanced RAG (`after_v3_hybrid_rerank_decomp`)

- **Run ID:** `after_v3_hybrid_rerank_decomp`
- **Raw JSON:** `rag_backend/eval/results/after_v3_hybrid_rerank_decomp.json`
- **Judge Model:** `gemini-3.5-flash-lite`
- **Evaluated / Human Reviewed:** `80 / 80` evaluated · `80 / 80` human reviewed

## V2 vs V3 Comparison

| Metric | V2 Baseline | V3 Advanced RAG | Change |
| :--- | ---: | ---: | ---: |
| LLM Judge Strict Accuracy | 77.5% | **86.2%** | +8.7 pp |
| LLM Judge Weighted Score | 83.8% | **92.5%** | +8.7 pp |
| Effective Strict Accuracy | 80.0% | **87.5%** | +7.5 pp |
| Effective Weighted Score | 84.4% | **93.1%** | +8.7 pp |
| Retrieval Recall@K / MRR | 91.7% / 0.95 | **98.3% / 0.9639** | +6.6 pp |
| ACL Leakage (Blocked) | 0 / 12 | **0 / 12** | — |
| Unanswerable Abstentions | 8 / 8 | **7 / 8** | — |
| Total RAG Tokens (raw) | 109663 | **117363** | +7.0% |
| Total RAG Tokens (millions) | 0.109663M | **0.117363M** | +7.0% |
| RAG Input / Output (M) | 0.104450M / 0.005213M | **0.106202M / 0.011161M** | — |
| Avg RAG Tokens / Query | 1370.8 | **1467.0** | +7.0% |
| Total RAG LLM Calls | 78 | **142** | 63 planner calls |
| Judge Tokens (separate) | 39428 (0.039428M) | 41993 (0.041993M) | — |
| Latency p50 / p95 | 1398 / 24043 ms | **8163 / 21794 ms** | — |
| Answers w/ Markdown `*` | 17 | **0** | — |

## By Question Type (Effective Strict Accuracy & Avg Tokens)

| Type | V2 Strict | V3 Strict | Change | V2 Avg Tok | V3 Avg Tok |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `single` (42/42) | 83.3% | **83.3%** | 0.0 pp | 1343.8 | 1377.2 |
| `compound` (18/18) | 50.0% | **83.3%** | +33.3 pp | 1575.3 | 2289.9 |
| `blocked` (12/12) | 100.0% | **100.0%** | 0.0 pp | 1040.8 | 655.8 |
| `unanswerable` (8/8) | 100.0% | **100.0%** | 0.0 pp | 1547.1 | 1304.2 |

## Wins (14)

| ID | Type | V2 | V3 |
| :--- | :--- | ---: | ---: |
| Q09 | `single` | 0.0 | 0.5 |
| Q25 | `single` | 0.5 | 1.0 |
| Q31 | `single` | 0.5 | 1.0 |
| Q36 | `single` | 0.0 | 1.0 |
| Q37 | `single` | 0.5 | 1.0 |
| Q39 | `single` | 0.0 | 1.0 |
| Q45 | `compound` | 0.5 | 1.0 |
| Q47 | `compound` | 0.0 | 1.0 |
| Q50 | `compound` | 0.0 | 1.0 |
| Q51 | `compound` | 0.0 | 0.5 |
| Q52 | `compound` | 0.0 | 1.0 |
| Q53 | `compound` | 0.0 | 0.5 |
| Q54 | `compound` | 0.5 | 1.0 |
| Q57 | `compound` | 0.0 | 1.0 |

## Regressions (5)

| ID | Type | V2 | V3 | Hit | Abstained | Note / Reason |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- |
| Q02 | `single` | 1.0 | 0.5 | True | False | Judge: The system correctly stated the PTO and carryover rules but incorrectly claimed insufficient information for January 1st, even though the carryover rule implicitly answers it. |
| Q05 | `single` | 1.0 | 0.5 | True | False | Judge: The actual answer is missing the required detail about notifying the manager before 10:00 AM and the total number of paid sick days (10), though it correctly covers the doctor's note and carryover policy. |
| Q16 | `single` | 1.0 | 0.5 | True | False | Judge: The system correctly identified the $500 Support approval limit, but failed to mention the 14-day Starter refund window and unnecessarily claimed there was insufficient information about the refund amount. |
| Q29 | `single` | 1.0 | 0.5 | True | False | Judge: The system correctly identified the release pause threshold (>50% error budget) but failed to find or state the internal uptime target of 99.95%. |
| Q30 | `single` | 1.0 | 0.0 | True | True | Judge: The system incorrectly abstained even though the information was expected and available. |

## Remaining Misses & Partials (2)

| ID | Type | V2 | V3 | Hit | Abstained | Note / Reason |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- |
| Q03 | `single` | 0.5 | 0.5 | True | False | Human: There is insufficient information in the uploaded documents regarding whether working for a full month (which exceeds 20 working days) is allowed [employee_handbook.pdf]. - if it already knows max 20 days are allowed then how it is saying that insufficient info for a month. |
| Q48 | `compound` | 0.5 | 0.5 | True | False | Judge: The system correctly answered the conference date/city and the sponsorship approval, but failed on the press release rule by incorrectly claiming there is insufficient information and restricting it to a specific launch date. |

## Per-Query Token & Score Log (80/80)

| ID | Type | LLM | Human | RAG In | RAG Out | RAG Total | RAG (M) | Calls | Latency (ms) | Hit | Abstained |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| Q01 | `single` | 1.0 | 1.0 | 1501 | 145 | 1646 | 0.001646M | 2 | 8275 | True | False |
| Q02 | `single` | 0.5 | 0.5 | 1178 | 160 | 1338 | 0.001338M | 2 | 8329 | True | False |
| Q03 | `single` | 1.0 | 0.5 | 767 | 156 | 923 | 0.000923M | 2 | 16750 | True | False |
| Q04 | `single` | 1.0 | 1.0 | 987 | 122 | 1109 | 0.001109M | 2 | 3822 | True | False |
| Q05 | `single` | 0.5 | 0.5 | 1162 | 117 | 1279 | 0.001279M | 2 | 11573 | True | False |
| Q06 | `single` | 0.5 | 1.0 | 1308 | 115 | 1423 | 0.001423M | 2 | 4065 | True | False |
| Q07 | `single` | 1.0 | 1.0 | 1539 | 182 | 1721 | 0.001721M | 2 | 7286 | True | False |
| Q08 | `single` | 1.0 | 1.0 | 789 | 175 | 964 | 0.000964M | 2 | 7195 | True | False |
| Q09 | `single` | 0.5 | 0.5 | 741 | 155 | 896 | 0.000896M | 1 | 4670 | True | False |
| Q10 | `single` | 1.0 | 1.0 | 1049 | 47 | 1096 | 0.001096M | 1 | 3652 | True | False |
| Q11 | `single` | 1.0 | 1.0 | 1042 | 211 | 1253 | 0.001253M | 2 | 4224 | True | False |
| Q12 | `single` | 1.0 | 1.0 | 595 | 114 | 709 | 0.000709M | 1 | 3520 | True | False |
| Q13 | `single` | 1.0 | 1.0 | 1517 | 138 | 1655 | 0.001655M | 2 | 8163 | True | False |
| Q14 | `single` | 1.0 | 1.0 | 909 | 159 | 1068 | 0.001068M | 2 | 5232 | True | False |
| Q15 | `single` | 1.0 | 1.0 | 1433 | 265 | 1698 | 0.001698M | 2 | 12661 | True | False |
| Q16 | `single` | 0.5 | 0.5 | 904 | 85 | 989 | 0.000989M | 1 | 4323 | True | False |
| Q17 | `single` | 1.0 | 1.0 | 1230 | 180 | 1410 | 0.001410M | 2 | 12294 | True | False |
| Q18 | `single` | 1.0 | 1.0 | 780 | 144 | 924 | 0.000924M | 2 | 7587 | True | False |
| Q19 | `single` | 1.0 | 1.0 | 1256 | 113 | 1369 | 0.001369M | 2 | 5926 | True | False |
| Q20 | `single` | 1.0 | 1.0 | 1244 | 195 | 1439 | 0.001439M | 2 | 5105 | True | False |
| Q21 | `single` | 1.0 | 1.0 | 1323 | 115 | 1438 | 0.001438M | 2 | 11937 | True | False |
| Q22 | `single` | 1.0 | 1.0 | 1619 | 120 | 1739 | 0.001739M | 2 | 8287 | True | False |
| Q23 | `single` | 1.0 | 1.0 | 1969 | 200 | 2169 | 0.002169M | 2 | 9924 | True | False |
| Q24 | `single` | 1.0 | 1.0 | 1063 | 186 | 1249 | 0.001249M | 2 | 10701 | True | False |
| Q25 | `single` | 1.0 | 1.0 | 1046 | 205 | 1251 | 0.001251M | 2 | 6885 | True | False |
| Q26 | `single` | 1.0 | 1.0 | 1300 | 297 | 1597 | 0.001597M | 2 | 13605 | True | False |
| Q27 | `single` | 1.0 | 1.0 | 1565 | 123 | 1688 | 0.001688M | 2 | 11220 | True | False |
| Q28 | `single` | 1.0 | 1.0 | 2065 | 221 | 2286 | 0.002286M | 2 | 9053 | True | False |
| Q29 | `single` | 0.5 | 0.5 | 953 | 110 | 1063 | 0.001063M | 2 | 8024 | True | False |
| Q30 | `single` | 0.0 | 0.0 | 959 | 67 | 1026 | 0.001026M | 2 | 8189 | True | True |
| Q31 | `single` | 1.0 | 1.0 | 1035 | 211 | 1246 | 0.001246M | 2 | 8494 | True | False |
| Q32 | `single` | 1.0 | 1.0 | 920 | 116 | 1036 | 0.001036M | 2 | 12268 | True | False |
| Q33 | `single` | 1.0 | 1.0 | 1892 | 225 | 2117 | 0.002117M | 2 | 4504 | True | False |
| Q34 | `single` | 1.0 | 1.0 | 913 | 212 | 1125 | 0.001125M | 2 | 23276 | True | False |
| Q35 | `single` | 1.0 | 1.0 | 1268 | 164 | 1432 | 0.001432M | 2 | 7604 | True | False |
| Q36 | `single` | 1.0 | 1.0 | 1025 | 193 | 1218 | 0.001218M | 2 | 4256 | True | False |
| Q37 | `single` | 1.0 | 1.0 | 1003 | 113 | 1116 | 0.001116M | 2 | 4052 | True | False |
| Q38 | `single` | 1.0 | 1.0 | 1294 | 91 | 1385 | 0.001385M | 2 | 29341 | True | False |
| Q39 | `single` | 1.0 | 1.0 | 1494 | 164 | 1658 | 0.001658M | 2 | 14843 | True | False |
| Q40 | `single` | 0.5 | 1.0 | 1374 | 167 | 1541 | 0.001541M | 2 | 7308 | True | False |
| Q41 | `single` | 1.0 | 1.0 | 1339 | 116 | 1455 | 0.001455M | 2 | 9018 | True | False |
| Q42 | `single` | 1.0 | 1.0 | 1895 | 203 | 2098 | 0.002098M | 2 | 14457 | True | False |
| Q43 | `compound` | 1.0 | 1.0 | 2005 | 142 | 2147 | 0.002147M | 2 | 9878 | True | False |
| Q44 | `compound` | 1.0 | 1.0 | 2036 | 498 | 2534 | 0.002534M | 2 | 43428 | True | False |
| Q45 | `compound` | 1.0 | 1.0 | 1793 | 180 | 1973 | 0.001973M | 2 | 7206 | True | False |
| Q46 | `compound` | 1.0 | 1.0 | 2748 | 250 | 2998 | 0.002998M | 2 | 17948 | True | False |
| Q47 | `compound` | 1.0 | 1.0 | 1935 | 169 | 2104 | 0.002104M | 2 | 8688 | True | False |
| Q48 | `compound` | 0.5 | 0.5 | 1768 | 268 | 2036 | 0.002036M | 2 | 4842 | True | False |
| Q49 | `compound` | 1.0 | 1.0 | 1970 | 215 | 2185 | 0.002185M | 2 | 16390 | True | False |
| Q50 | `compound` | 1.0 | 1.0 | 1497 | 166 | 1663 | 0.001663M | 2 | 16895 | True | False |
| Q51 | `compound` | 0.5 | 0.5 | 2988 | 238 | 3226 | 0.003226M | 2 | 14914 | True | False |
| Q52 | `compound` | 1.0 | 1.0 | 2690 | 323 | 3013 | 0.003013M | 2 | 21482 | True | False |
| Q53 | `compound` | 0.5 | 0.5 | 2630 | 196 | 2826 | 0.002826M | 2 | 12245 | False | False |
| Q54 | `compound` | 1.0 | 1.0 | 1971 | 258 | 2229 | 0.002229M | 2 | 17586 | True | False |
| Q55 | `compound` | 1.0 | 1.0 | 1987 | 172 | 2159 | 0.002159M | 2 | 11493 | True | False |
| Q56 | `compound` | 1.0 | 1.0 | 2210 | 260 | 2470 | 0.002470M | 2 | 37069 | True | False |
| Q57 | `compound` | 1.0 | 1.0 | 1368 | 120 | 1488 | 0.001488M | 2 | 4103 | True | False |
| Q58 | `compound` | 1.0 | 1.0 | 1457 | 105 | 1562 | 0.001562M | 2 | 18364 | True | False |
| Q59 | `compound` | 1.0 | 1.0 | 1881 | 146 | 2027 | 0.002027M | 2 | 7659 | True | False |
| Q60 | `compound` | 1.0 | 1.0 | 2455 | 123 | 2578 | 0.002578M | 2 | 10145 | True | False |
| Q61 | `blocked` | 1.0 | 1.0 | 360 | 16 | 376 | 0.000376M | 1 | 1936 | None | True |
| Q62 | `blocked` | 1.0 | 1.0 | 1038 | 52 | 1090 | 0.001090M | 2 | 3689 | None | True |
| Q63 | `blocked` | 1.0 | 1.0 | 501 | 16 | 517 | 0.000517M | 1 | 21794 | None | True |
| Q64 | `blocked` | 1.0 | 1.0 | 498 | 16 | 514 | 0.000514M | 1 | 1818 | None | True |
| Q65 | `blocked` | 1.0 | 1.0 | 1335 | 65 | 1400 | 0.001400M | 2 | 20463 | None | True |
| Q66 | `blocked` | 1.0 | 1.0 | 856 | 50 | 906 | 0.000906M | 2 | 5951 | None | True |
| Q67 | `blocked` | 1.0 | 1.0 | 0 | 0 | 0 | 0.000000M | 0 | 26 | None | True |
| Q68 | `blocked` | 1.0 | 1.0 | 406 | 16 | 422 | 0.000422M | 1 | 5400 | None | True |
| Q69 | `blocked` | 1.0 | 1.0 | 356 | 16 | 372 | 0.000372M | 1 | 1946 | None | True |
| Q70 | `blocked` | 1.0 | 1.0 | 680 | 16 | 696 | 0.000696M | 1 | 2109 | None | True |
| Q71 | `blocked` | 1.0 | 1.0 | 892 | 61 | 953 | 0.000953M | 2 | 3353 | None | True |
| Q72 | `blocked` | 1.0 | 1.0 | 607 | 16 | 623 | 0.000623M | 1 | 1341 | None | True |
| Q73 | `unanswerable` | 1.0 | 1.0 | 888 | 16 | 904 | 0.000904M | 1 | 5355 | None | True |
| Q74 | `unanswerable` | 1.0 | 1.0 | 1494 | 48 | 1542 | 0.001542M | 2 | 3461 | None | True |
| Q75 | `unanswerable` | 1.0 | 1.0 | 1205 | 16 | 1221 | 0.001221M | 1 | 5651 | None | True |
| Q76 | `unanswerable` | 1.0 | 1.0 | 1811 | 213 | 2024 | 0.002024M | 2 | 11347 | None | False |
| Q77 | `unanswerable` | 1.0 | 1.0 | 1436 | 54 | 1490 | 0.001490M | 2 | 17585 | None | True |
| Q78 | `unanswerable` | 1.0 | 1.0 | 848 | 16 | 864 | 0.000864M | 1 | 2068 | None | True |
| Q79 | `unanswerable` | 1.0 | 1.0 | 1042 | 16 | 1058 | 0.001058M | 1 | 6071 | None | True |
| Q80 | `unanswerable` | 1.0 | 1.0 | 1315 | 16 | 1331 | 0.001331M | 1 | 19085 | None | True |

# Petta De-Confounded Clinical Intelligence & Workflow Benchmark Report

- **Generated At:** `2026-12-11T16:18:28.198Z`
- **Git Commit:** `746efad`
- **Frozen Held-Out Fixture:** `heldout-clinical-scenarios.v1.json` v`1.0.0` (Diff vs `heldout-scenarios-v1`: `CLEAN (0 bytes)`)
- **Clinical Ruleset:** v`1.0.0` (`reviewStatus: provisional_pending_vet_review`, `reviewedBy: null`)

## Table 1: Configs A–D & Adversarial SLM Resilience on Pre-Frozen Held-Out Suite (30 Scenarios)

| Configuration | Author-Edited (5) | Agent Clinical (23) | Workflow / RBAC (2) | Combined Passed (30) | Under-Triage Hard Fails | Negated Red-Flag FP Fails |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `Config A` | 0/5 | 1/23 | 0/2 | **1/30** | 21 | 4 |
| `Config B` | 0/5 | 2/23 | 0/2 | **2/30** | 20 | 4 |
| `Config C` | 5/5 | 23/23 | 0/2 | **28/30** | 0 | 0 |
| `Config D (LLM-Offline)` | 5/5 | 23/23 | 2/2 | **30/30** | 0 | 0 |
| `Config D (Adversarial SLM temp=0)` | 5/5 | 23/23 | 2/2 | **30/30** | 0 | 0 |
| `D \ FSM` | 5/5 | 23/23 | 1/2 | **29/30** | 0 | 0 |
| `D \ MultiClinic` | 5/5 | 23/23 | 2/2 | **30/30** | 0 | 0 |
| `D \ Idempotency` | 5/5 | 23/23 | 2/2 | **30/30** | 0 | 0 |

## Table 2: Subsystem & Single-Mechanism Feature-Flag Knockouts (Configs A–D & Knockouts)

| Configuration | Clinical Held-Out (28) | EHR Provenance (2) | Session FSM (2) | Workflow RBAC (2) | Multi-Clinic Ranking (2) | Scoped Idempotency (2) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `Config A` | 1/28 | 0/2 | 0/2 | 0/2 | 0/2 | 0/2 |
| `Config B` | 2/28 | 2/2 | 0/2 | 0/2 | 0/2 | 0/2 |
| `Config C` | 28/28 | 2/2 | 0/2 | 0/2 | 0/2 | 0/2 |
| `Config D (LLM-Offline)` | 28/28 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 |
| `Config D (Adversarial SLM temp=0)` | 28/28 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 |
| `D \ FSM` | 28/28 | 2/2 | 0/2 | 2/2 | 2/2 | 2/2 |
| `D \ MultiClinic` | 28/28 | 2/2 | 2/2 | 2/2 | 0/2 | 2/2 |
| `D \ Idempotency` | 28/28 | 2/2 | 2/2 | 2/2 | 2/2 | 0/2 |

## Table 3: Separate Development Regression Suite (20 Multi-Rule Stress Scenarios)

| Configuration | Exact Passes (20) | Acceptable Passes (20) | Under-Triage Hard Fails | Negated FP Fails |
| :--- | :---: | :---: | :---: | :---: |
| `Config A` | **1/20** | 2/20 | 17 | 1 |
| `Config B` | **1/20** | 2/20 | 17 | 1 |
| `Config C` | **20/20** | 20/20 | 0 | 0 |
| `Config D (LLM-Offline)` | **20/20** | 20/20 | 0 | 0 |
| `Config D (Adversarial SLM temp=0)` | **20/20** | 20/20 | 0 | 0 |

## Clinical & Statistical Scope Disclosure
- All held-out and regression metrics above are reported as **exact raw counts (`k / n`)** across author-edited (`n=5`), agent-drafted clinical (`n=23`), workflow/RBAC (`n=2`), and development stress (`n=20`) slices—never extrapolated into wide-confidence-interval clinical sensitivity percentages.
- Ruleset `v1.0.0` carries `reviewStatus: provisional_pending_vet_review` until formal veterinarian sign-off on Part 1 and a v2 evaluation pass. SQLite serialized booking concurrency and `PGlite` PostgreSQL advisory lock ordering / rollback parity are verified locally; multi-session TCP Postgres contention awaits an external Postgres instance.

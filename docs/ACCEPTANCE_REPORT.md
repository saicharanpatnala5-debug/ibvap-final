# IBVAP End-to-End Remediation Acceptance Report

**Branch:** `fix/ibvap-stability`  
**Audit & Verification Date:** December 8, 2026  
**Target Environment:** Windows Host + Docker PostgreSQL 16 (`postgres:16-alpine`), Java 21 LTS, Node.js 22, Python 3.14.2  
**Test Isolation Policy:** Zero test mutations executed against development PostgreSQL database `ibvap`. All write & E2E suites ran against isolated PostgreSQL `ibvap_test` (ports `13000`/`18080`/`18000`/`18001`) or Spring H2 `@ActiveProfiles("test")`.

---

## 1. Automated Verification Matrix (Observed Results)

| Suite / Check | Command Executed | Scope | Result | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **TypeScript Compile & Lint** | `npm run lint` (`frontend` + `gateway`) | `tsc --noEmit` across UI and Gateway | **PASS (Exit 0)** | 0 compiler or type errors |
| **Production Build** | `mvnw.cmd package -DskipTests` + `npm run build` | Core JAR (`0.1.0`), Vite bundle (`2,733 kB`), Gateway `esbuild` bundle (`170.6 kB`) | **PASS (Exit 0)** | Built cleanly before E2E verification |
| **Frontend Unit Tests** | `npm run test:frontend` | 11 Vitest suites (ANPR, Zone/Alert engine, Hydration, Forensics, Copilot UI, Playback) | **57 / 57 PASSED** | Real unit tests in Vitest 5.1.0 |
| **Gateway Unit & Security Tests** | `npm run test:gateway` | 16 Vitest suites (Copilot grounding, Gemini config/timeouts, Health honesty, SSRF/Origin/Auth, Media proxy, ANPR validation) | **74 / 74 PASSED** | `--fileParallelism=false` |
| **Core Service Tests** | `cd core-service; .\mvnw.cmd test` | 18 Spring/JUnit test classes (PostgreSQL persistence contracts, migrations, BCrypt/Bearer auth, zone/alert CRUD, isolation guards) | **34 / 34 PASSED** | 0 Failures, 0 Errors, 0 Skipped |
| **AI-Service Pytest** | `cd ai-service; .\.venv\Scripts\python.exe -m pytest -v` | Detection, ByteTrack, Golden Cases 1–3, multi-scale ANPR, RTSP lifecycle, zones + Zone API sync, media frame extraction, weapon honesty | **76 / 76 PASSED** | 0 Failures, 0 Skipped |
| **Awiros Service Syntax** | `.\awiros-service\.venv\Scripts\python.exe -m py_compile awiros-service/main.py` | PaddleOCR service module compilation | **PASS (Exit 0)** | Runtime verified inside E2E stack (`18001`) |
| **Golden E2E Suite** | `npm run golden` (`frontend/tests/golden.spec.ts`) | Clean startup, Demo runner PG check, upload analysis, Registry target plates, zero false alerts, 3x Copilot consistency, Core stop/restart durability, DB reset guard (`ibvap_test`) | **8 PASSED, 1 SKIPPED** | Test I skipped cleanly (`samples/demo_scenario.mp4` not present) |
| **Stage 9 Operator Workflow E2E** | `npx playwright test frontend/tests/stage9_e2e_workflows.spec.ts` | Degraded health badge honesty, Video Intel tab, polygon zone draw & reload persistence, alert ack/resolve & reload persistence, ANPR manual edit (`KA51AB130`) & reload persistence, Search filters | **2 / 2 PASSED** | Verified on isolated `ibvap_test` |
| **Consolidated E2E Regressions** | `npx playwright test` across `task10_2`, `task10`, `task7`, `task8_2`, `task8_playback`, `task9_demo_integrity` | Playback smoothness, durable SHA-256 media, service restart durability, fixture quarantine, overlay/Registry/Copilot sync, key config timeout/cancel UI, timestamp freeze | **11 / 11 PASSED** | Verified sequentially on `ibvap_test` (10.5m) |

---

## 2. Empirical AI & ANPR Benchmark Measurements

### 2.1 Synthetic 220-Sample Plate Benchmark (`ai-service/scripts/eval_anpr.py`)
Measured on 220 synthetic distorted plate crops (`samples/synthetic_plates/`, output saved to `samples/anpr_synthetic_benchmark.json`) using `fast-alpr` (`yolo-v9-t-384-license-plate-end2end` + `cct-s-v2-global-model`) with IBVAP `PlateValidator`:

| Category | Samples | Exact Match % | <= 1 Char Error % | CER % | Format Valid % | Avg Latency (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Clean** | 44 | 97.73% | 97.73% | 0.69% | 97.73% | 25.4 ms |
| **Low-Light** | 44 | 95.45% | 100.00% | 0.46% | 97.73% | 23.7 ms |
| **Noise** | 44 | 95.45% | 97.73% | 0.92% | 97.73% | 27.1 ms |
| **Blur** | 44 | 77.27% | 93.18% | 3.68% | 90.91% | 25.8 ms |
| **Perspective** | 44 | 75.00% | 97.73% | 2.77% | 90.91% | 24.5 ms |
| **OVERALL SYNTHETIC** | **220** | **88.18%** | **97.27%** | **1.70%** | **95.00%** | **25.3 ms** |

### 2.2 Real Street Surveillance Footage (`samples/whatsapp_video_2026_09_09_842pm.mp4`)
- **Clip Properties**: `1280x720`, `30.0 FPS`, `534` frames (`17.87s`), canonical SHA-256 prefix `b4fe5506f262a309`.
- **Full-Clip Tracking Counts (Persisted in PostgreSQL `analysis_runs`)**:
  - **34 unique vehicles** (`car: 23`, `two-wheeler: 6`, `auto-rickshaw: 5`, `truck_bus: 0`)
  - **4 unique pedestrians**
  - **38 total tracks** (`15` moving, `19` stationary)
- **ANPR Results vs. Independently Verified Ground Truth (`samples/golden_plates_reviewed.json`)**:
  - `TN55CZ5446` (Track #1 / reviewed Track #101, silver MPV, `0.6s`): **`100.0%` `CONFIRMED`** (`car`)
  - `KA01MW4498` (Track #36 / reviewed Track #44, yellow SUV, `4.0s`): **`99.8%` `CONFIRMED`** (`car`)
  - **Independently verified foreground legible plates recognized: 2 / 2 (100%)**.
  - **Additional scene reads (`discoveredPlates`, 11 total)**:
    - `CONFIRMED`: `HR51AZ3919` (`100.0%`), `KA01MV6630` (`99.2%`), `KA01AL6520` (`98.2%`)
    - `TENTATIVE`: `KA01AKA6520` (`89.8%`)
    - `NEEDS_REVIEW` (low-conf / incomplete / blurry provisional reads): `KA01MV66` (`97.5%`), `KA04128` (`71.9%`), `KA03SKA50` (`83.0%`), `KA03KA4533` (`75.1%`), `KA03ALKA20` (`84.3%`)
    - `UNREAD*` / placeholder strings exposed: **0**
- **Golden Case Suite (`ai-service/tests/test_golden_cases.py`)**:
  - Case 1 (Plate Reading on frames 120–129): **PASS**
  - Case 2 (Auto-rickshaw classification via OpenCLIP): **PASS**
  - Case 3 (Fast-moving vehicle continuous track across frames): **PASS**

### 2.3 Weapon Detection Benchmark (`ai-service/scripts/eval_weapons.py`)
- Measured status written to `samples/weapon_eval_results.json`:
  - `status`: `"UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED"`
  - `weights_present`: `false` (`models/weapons.pt` not bundled)
  - `per_class_metrics`: `null` (zero fabricated numbers)

---

## 3. Development Database (`ibvap`) Integrity Proof

Direct `psql` table counts against development database `ibvap` before and after running all isolated Playwright E2E and Maven/Pytest/Vitest suites:

| Table | Before E2E Suites | After All E2E Suites | Delta |
| :--- | :---: | :---: | :---: |
| `cameras` | 5 | 5 | `0` |
| `analysis_runs` | 30 | 30 | `0` |
| `vehicle_records` | 17 | 17 | `0` |
| `virtual_zones` | 2 | 2 | `0` |
| `alert_incidents` | 0 | 0 | `0` |
| `audit_log` | 481 | 481 | `0` |

All integration/E2E mutations remained strictly confined to `ibvap_test` and ephemeral H2 in-memory unit runs.

# IBVAP — Target System Architecture

This document reflects the verified runtime architecture, data flow, persistence model, and security boundaries of IBVAP on branch `fix/ibvap-stability`.

## 1. Multi-Service Topology

```mermaid
flowchart TD
    Operator["Operator Browser (React 19 + TypeScript + Vite)"]
    Gateway["API Gateway (Express 4, Port 3000)"]
    Core["Core Service (Spring Boot 3.3.5 / Java 21 LTS, Port 8080)"]
    Postgres["PostgreSQL 16 Container (ibvap / ibvap_test, Port 5432)"]
    AI["AI Service (FastAPI / Python 3.14, Port 8000)"]
    Awiros["Awiros ANPR OCR (FastAPI / PaddleOCR PP-OCRv5, Port 8001)"]
    Gemini["Google Gemini API (@google/genai, Optional In-Memory Key)"]
    RTSP["IP / RTSP CCTV Streams or Uploaded Video Files"]

    Operator -->|"Static UI & /api/*"| Gateway
    Gateway -->|"Proxy /api/cameras, /api/zones, /api/alerts, /api/vehicles, /api/analyses, /api/search, /api/audit, /api/auth"| Core
    Gateway -->|"Proxy /api/vision/* (REST, Range 206, MJPEG, WebSocket)"| AI
    Gateway -->|"In-Memory Key, Model Discovery, Frame-Grounded Inference (/api/ai/*)"| Gemini
    Core -->|"JDBC / JPA + Migrations V1_1..V1_4"| Postgres
    AI -->|"Analysis Runs, Vehicles & Zone Events (X-Service-Token)"| Core
    AI -->|"Plate Crop OCR Request"| Awiros
    RTSP -->|"OpenCV Capture / Durable Disk Upload"| AI
```

---

## 2. Service Responsibilities & Ports

| Service | Runtime / Tech | Default Port | Core Responsibilities |
| :--- | :--- | :---: | :--- |
| **`frontend/`** | React 19, TypeScript 5.8, Vite 6.4.6, Tailwind CSS | Dev `5173` / Prod via `3000` | VMS operator workstation: Live Monitor (`CameraGrid`, `CameraFeed`), `ZoneDrawer`, `AlertsPanel`, `ANPRRegistryView` + `PlateDossierModal`, `FootageIntelligenceView`, `SearchLogView`, `AICommandCenter`, `Navbar` health status badge. Uses client COCO-SSD only as offline browser fallback. |
| **`gateway/`** | Node.js 22, Express 4.21, `esbuild`, `@google/genai` | `3000` | Serves built `frontend/dist`; probes PostgreSQL/Core/AI/Awiros for truthful `/api/health`; enforces SSRF + `aiAccessControl` + rate limits; proxies REST, HTTP `206` Range media, MJPEG streams, and WebSockets; hosts Gemini multimodal Copilot with grounded heuristic fallback. |
| **`core-service/`** | Java 21 LTS, Spring Boot 3.3.5, Maven | `8080` | Authoritative PostgreSQL system of record: cameras, lifecycle flags (`archived`, `isTestFixture`, `sourceOrigin`), `analysis_runs` (`QUEUED`/`RUNNING`/`COMPLETED`/`FAILED`/`ARCHIVED`), `vehicle_records`, `virtual_zones`, `alert_incidents`, `incidents`, `events`, append-only `audit_log`, BCrypt authentication + session tokens, `/internal/**` service token guard. |
| **`ai-service/`** | Python 3.14.2, FastAPI, Ultralytics YOLO26s, OpenCLIP `ViT-B-32`, Fast-ALPR ONNX, RapidOCR ONNX | `8000` | Multi-object detection + `TrackingManager` (ByteTrack), `ZoneBreachMonitor` (polygon/line/dwell/exit), `FastALPREngine` (multi-scale + multi-frame voting + telemetry timing), `BackgroundVideoJobManager` (`ThreadPoolExecutor(max_workers=2)`), durable SHA-256 `/media/*` + timestamp-exact `/media/{ref}/frame?t=`, RTSP/HTTP `VideoSourceManager`. Experimental `WeaponDetector` stays `UNAVAILABLE` unless external weights exist. |
| **`awiros-service/`** | Python, FastAPI, PaddleOCR PP-OCRv5 (`Awiros/anpr-ocr`) | `8001` | Indian specialist 1-row and 2-row license plate recognition endpoint (`POST /ocr/read-plate`) executed off the event loop via `asyncio.to_thread` with restricted CORS. |
| **`postgres`** | `postgres:16-alpine` (Docker) | `5432` | Mandatory persistent storage in dev and prod (`ibvap`); isolated database (`ibvap_test`) reserved strictly for test harnesses (`tools/test-stack.js`, Maven Postgres integration tests). |

---

## 3. Core Data Flows

### 3.1 Uploaded Footage & Durable Playback Pipeline
1. Operator uploads video via `AddCameraModal` (`POST /api/vision/media/upload`) or re-links an expired legacy feed.
2. `ai-service` hashes bytes with canonical SHA-256 prefix (16 hex chars, matching path hashing), stores `<hash>.<ext>` on disk (`IBVAP_UPLOAD_DIR`), probes metadata via OpenCV, and serves byte-range video (`HTTP 206`) via `/api/vision/media/<hash>.<ext>`.
3. Frontend persists camera via `POST /api/cameras` (`sourceOrigin: UPLOAD_MEDIA`, never storing `blob:` URLs), then schedules background analysis (`POST /api/vision/analyze/start`).
4. `BackgroundVideoJobManager` runs inference in a background thread so `/health` and playback remain non-blocking, writes versioned cache JSON (`CACHE_SCHEMA_VERSION = 2`), records real OCR latency via `perf_counter()`, and posts the authoritative `analysis_runs` summary + `vehicle_records` directly to `core-service`.
5. `CameraFeed.tsx` plays `<video src="/api/vision/media/...">` immediately at native speed, suppresses live `/detect` polling once background analysis is queued/running/completed, and renders pre-indexed detections synchronized with `currentTime` (`0.45s` gap guard).

### 3.2 Live IP / RTSP Stream Ingestion
1. `AddCameraModal` validates URLs via `POST /api/streams/validate` (SSRF private/link-local guard + `ai-service` `probe_stream_endpoint` real connection check; credentials masked in logs/responses).
2. Active cameras onboard into `ai-service` (`POST /api/vision/sources`) where `ActiveVideoSource` runs bounded capture queue (`queue.Queue`), detection/tracking, `ZoneBreachMonitor`, MJPEG (`/stream/{id}`), and WebSocket telemetry (`/ws/{id}`), forwarding zone events to Core `POST /internal/events`.

### 3.3 ANPR Consensus & 4-Stack Validation Contract
- Canonical Indian format validator synchronized across Python (`anpr.py`), TypeScript (`anprEngine.ts`, `gateway/server.ts`), and Java (`VehicleRegistryService.java`):
  - Standard CMVR format (`^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{3,4}$`) and Bharat Series (`^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$`), supporting 1–4 trailing digits when validating, edit-minimizing `(4, 3)` tail repair, and fragment/placeholder quarantine (`UNREAD*` strings suppressed; 0–2 digit tails marked `NEEDS_REVIEW`).
- Manual operator edits (`ANPRRegistryView` / `PlateDossierModal`) persist via `PUT /api/vehicles/{plate}/correct` (with `POST` fallback on 404).

### 3.4 AI Copilot Grounding & Key Lifecycle
- API keys entered via the UI are stored strictly in Gateway process memory (`savedToDisk: false`) and redacted across errors/logs.
- Key verification executes bounded `10s` model discovery and `10s`/`25s` inference probes via `@google/genai` (`vertexai: false`) with `AbortController` UI cancellation.
- `/api/ai/chat` validates `{ cameraId, analysisId, clipHash }` against `core-service` (`403` on mismatch), extracts exact still frame(s) via `/api/vision/media/{ref}/frame?t=<sec>` without disturbing live playback, and separates visual observation vs. recorded PostgreSQL telemetry.

---

## 4. Database Schema & Migrations

`core-service` initializes tables idempotently from `schema.sql` and executes Java startup migrations:
1. `V1_1__PurgeObsoleteWatchlistAlerts` (`WatchlistCleanupMigration`): purges legacy synthetic watchlist entries safely.
2. `V1_2__CreateAnalysisRunsAndVehicleAssoc` (`AnalysisRunsMigration`): adds `analysis_runs` table and analysis/crop associations on `vehicle_records`.
3. `V1_3__CameraLifecycleAndFixtureMetadata` (`CameraLifecycleMigration`): adds `archived`, `is_test_fixture`, `source_origin`, `archived_at` on `cameras` without deleting records.
4. `V1_4__NormalizeNullCameraLifecycleFlags` (`CameraLifecycleMigration`): normalizes legacy `NULL` booleans to `FALSE` (`records_deleted=0`).

---

## 5. Security Controls & Test Isolation

- **Dev vs. Test DB Isolation**: `tools/test-stack.js` runs E2E stacks on isolated ports (`13000/18080/18000/18001`) against PostgreSQL database `ibvap_test`, guarded by explicit `current_database() <> 'ibvap_test'` SQL aborts and Core `TestDatabaseGuard` (`403 PROTECTED_DEV_DATABASE`). `ai-service/tests/conftest.py` redirects uploads/caches to pytest `tmp_path` and Core calls to mock port `18999`.
- **Service & Operator Auth**: `WebConfig` restricts CORS headers and enforces `X-Service-Token` on `/internal/**` when `SERVICE_TOKEN` is configured. `AuthController` enforces BCrypt password verification (`work factor 10`) and random session bearer tokens on `/api/auth/me`.
- **Gateway Controls**: `aiAccessControl` verifies loopback remote socket (`isLoopbackRemoteAddress`, ignoring spoofable `Host`), validates `Origin` safely (`403` on malformed/cross-origin/cross-site), and enforces bearer token when `API_ACCESS_TOKEN` is required.

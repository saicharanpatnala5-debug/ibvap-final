# IBVAP — Intelligent Border Video Analytics Platform

IBVAP is a multi-service perimeter surveillance platform combining real-time computer vision, ByteTrack multi-object tracking, virtual zone/tripwire monitoring, Indian ANPR license plate recognition, PostgreSQL durability, and an evidence-grounded AI Copilot.

---

## Architecture Overview

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for detailed component diagrams, database migrations, and security boundaries.

| Directory | Stack | Port | Role |
| :--- | :--- | :---: | :--- |
| [`frontend/`](frontend) | React 19, TypeScript 5.8, Vite 6, Tailwind CSS | `5173` (dev) / `3000` (prod) | Operator workstation (Live Monitor, Alerts, Vehicle Registry, Video Intel, Search/Audit Log, Copilot) |
| [`gateway/`](gateway) | Node.js 22, Express 4, `@google/genai`, `esbuild` | `3000` | Static UI server, `/api/*` proxy (REST, Range `206`, MJPEG, WS), truthful `/api/health`, Gemini/grounded Copilot |
| [`core-service/`](core-service) | Java 21 LTS, Spring Boot 3.3.5, Maven | `8080` | Mandatory PostgreSQL persistence (`ibvap`), `analysis_runs`, alerts, zones, vehicles, BCrypt/Bearer auth, append-only audit log |
| [`ai-service/`](ai-service) | Python 3.14, FastAPI, YOLO26s, OpenCLIP `ViT-B-32`, Fast-ALPR, RapidOCR | `8000` | Object detection, tracking, `ZoneBreachMonitor`, background video analysis, durable SHA-256 media + `/frame?t=`, RTSP ingestion |
| [`awiros-service/`](awiros-service) | Python, FastAPI, PaddleOCR PP-OCRv5 | `8001` | Specialist 1-row and 2-row Indian license plate OCR microservice |

---

## Prerequisites

- **Docker** (PostgreSQL 16 via `docker-compose.yml`)
- **Node.js 22+** and **npm**
- **Java 21 LTS** (Temurin / OpenJDK 21)
- **Python 3.11+** (`ai-service/.venv` and `awiros-service/.venv`)

---

## Quick Start

### 1. Start PostgreSQL and Build Production Artifacts
```powershell
docker compose up -d postgres --wait
cd core-service; .\mvnw.cmd package -DskipTests; cd ..
npm run build
```

### 2. Launch Full Stack (Production Supervisor)
```powershell
npm start
# Or via Safe Demo Launcher (checks PostgreSQL, builds if needed, polls health, prints summary):
npm run demo
```
Check health endpoint:
```powershell
curl http://localhost:3000/api/health
```
Stop all services cleanly:
```powershell
npm run stop
```

---

## AI Copilot & External Integrations

- **No Secrets Committed**: Neither `.env` credentials nor live `GEMINI_API_KEY` values are stored in the repository.
- **Offline / Fallback Mode**: Without an API key, the Copilot runs in grounded local heuristic mode strictly bound to PostgreSQL `analysis_runs` and refuses fabricated detections (`403` on camera/analysis ownership mismatch).
- **Online Mode**: Operators can enter a Google AI Studio Gemini key in the UI (`Set API Key`, stored in memory only, `savedToDisk: false`) with bounded timeouts (`10s` model discovery, `10s`/`25s` inference probe), dynamic model selection (`gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`), and exact timestamp frame extraction (`/api/vision/media/<ref>/frame?t=<sec>`).
- **Weapon Detection (Beta)**: Disabled by default and reports `UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED` unless external weights (`models/weapons.pt` or `.onnx`) are provided.
- **VAHAN Registry**: Operates offline (`External VAHAN Offline • Local ANPR`) unless an authorized government API integration is supplied.

---

## Verification & Automated Tests

All unit, integration, and isolated E2E tests keep development database `ibvap` completely untouched (`ibvap_test` and temporary test caches only).

```powershell
# TypeScript checks
npm run lint

# Frontend (57 tests) & Gateway (74 tests)
npm run test

# Java Core Service (34 tests)
cd core-service; .\mvnw.cmd test

# Python AI-Service (76 tests, including Golden Cases 1-3)
cd ai-service; .\.venv\Scripts\python.exe -m pytest -v

# Isolated Playwright Golden Suite against ibvap_test (8 passed, 1 skipped optional clip)
npm run golden

# AI Benchmarks
cd ai-service; .\.venv\Scripts\python.exe scripts\eval_anpr.py
cd ai-service; .\.venv\Scripts\python.exe scripts\eval_weapons.py
```

Detailed evidence, issue statuses, and measured benchmarks are documented in:
- [docs/ACCEPTANCE_REPORT.md](docs/ACCEPTANCE_REPORT.md)
- [docs/OPEN_ISSUES.md](docs/OPEN_ISSUES.md)
- [docs/REMAINING_LIMITATIONS.md](docs/REMAINING_LIMITATIONS.md)
- [docs/WORKING_RULES.md](docs/WORKING_RULES.md)

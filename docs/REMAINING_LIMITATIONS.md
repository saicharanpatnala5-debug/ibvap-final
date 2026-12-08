# IBVAP — Remaining Limitations & External Dependencies

This document lists verified constraints, unconfigured external integrations, and operational assumptions that remain open after Stage 1–12 remediation.

## 1. External Dependencies Required for Full Production Capabilities

| Capability | Current Runtime State | Missing Dependency / Configuration | Operational Impact |
| :--- | :--- | :--- | :--- |
| **Online Gemini Vision Copilot** | Grounded local heuristic fallback works offline (`NO_API_KEY`); key modal & model discovery work with user-supplied key in memory | Valid Google AI Studio `GEMINI_API_KEY` entered via UI Set API Key modal (no secrets persisted on disk or committed) | Live Gemini multimodal inference was not executed in post-restart verification because no external API key is active in process memory. |
| **Experimental Weapon Detection** | Returns honest `UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED`; feature flag off by default | Trained weapon weights (`models/weapons.pt` or `models/weapons.onnx`) | No weapon detections or precision/recall benchmarks can be produced until external trained weights are supplied. |
| **Government VAHAN / RTO Ownership Lookup** | Displays `External VAHAN Offline • Local ANPR` (`#vahan-connection-status-pill`); local synthetic demo lookup excluded cleanly from real plates | Authorized Parivahan / VAHAN API credentials and endpoint configuration | Unseeded plates report `"Plate read - no registry record"` with zero fabricated owner dossiers. |
| **Physical IP / RTSP Cameras** | Tested via mocked/isolated unit & API lifecycle suites and unreachable-stream UI quarantine | Physical ONVIF/RTSP camera stream or live MediaMTX publisher against active stack | Real camera hardware latency, network packet loss, and night-IR optical quality depend on deployed CCTV sensors. |

---

## 2. Measured Computer Vision & Optical Limitations

1. **CPU Inference Throughput vs. Smooth Playback**:
   - Standard host x86_64 CPU runs YOLO26s + ByteTrack + multi-scale ANPR below real-time 15 FPS (~7.7 minutes for full uncached 534-frame clip indexing in background workers).
   - Uploaded footage mitigates this through background indexing (`BackgroundVideoJobManager`) + versioned caching (`CACHE_SCHEMA_VERSION = 2`) so playback executes smoothly at native clip FPS while detections hydrate synchronously. Live RTSP streams without GPU compute will process frames at CPU throughput capacity via bounded frame dropping.
2. **Low-Resolution / Compressed Video & Dual-Row Plates**:
   - Compressed social/CCTV streams (`1280x720` or lower) introduce motion blur and oblique compression on distant vehicles and dual-row motorcycle plates (e.g., provisional blurry candidates such as `KA01MV66` or dual-row `KA03JS` reads remain flagged in `NEEDS_REVIEW`).
   - Occasional vehicle class misattribution occurs on occluded crops (e.g., dark SUV `HR51AZ3919` tagged `auto-rickshaw` at `7.4s`, two-wheeler crop grouped near adjacent car track).
3. **Optional Demo Media Clip**:
   - `frontend/tests/golden.spec.ts` Test I (`demo_scenario.mp4`) skips cleanly because `samples/demo_scenario.mp4` is not bundled in git (`.gitignore` excludes `.mp4` files except manually placed sample clips).
4. **H2 Test Profile vs. PostgreSQL Runtime**:
   - Unit tests (`Stage5`, `Stage6`, `Stage8`, `WatchlistCleanupMigrationTest`) use Maven Spring `@ActiveProfiles("test")` H2 PostgreSQL-compatibility mode for fast offline compilation; production and E2E stacks enforce mandatory PostgreSQL 16 (`allow-h2-fallback=false`).

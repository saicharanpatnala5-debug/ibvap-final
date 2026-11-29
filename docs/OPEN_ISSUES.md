# IBVAP — OPEN ISSUES LEDGER

This ledger tracks all user-reported bugs, behavioral defects, and stability issues across the IBVAP platform.

## Issue Closure Rule

An issue can become `fixed-verified` only after:
1. Its root cause has been definitively identified.
2. A relevant test reproducing the defect has passed.
3. The actual running UI has been tested under the user's real workflow (uploading footage, playback controls, observation).
4. Concrete evidence (logs, UI verification, metrics) has been recorded in the ledger.

> [!IMPORTANT]
> A code change or passing isolated test is not sufficient.
> Never change any issue to `fixed-verified` based solely on your own implementation report.
> Allowed statuses: `open` and `fixed-verified`.

---

## Active Issues Ledger

| ID | My words | Evidence | Status | Verification evidence |
|---|---|---|---|---|
| **I-01** | H2 fallback banner appears because PostgreSQL is not running. | Database warning visible at 0:00 and throughout the 102-second recording. `/api/health` reports `"engine": "H2_FILE_FALLBACK"`. | `open` | |
| **I-02** | Every reply says Offline mode: NO_API_KEY. The bot cannot explain the scene. Offline counts change between 18 vehicles, 5 pedestrians, 23 tracks; 20, 8, 28; and 4, 1, 5. UNREADBA appears as a plate. Gateway Down badge flickers. | Copilot output in UI recording; inconsistent count responses and flickering gateway connection indicators during playback. | `open` | |
| **I-03** | Every part of the screen computes its own numbers. Registry, overlay, Copilot and reports disagree. Tests don't match how I actually use the application. | Discrepancies observed across Dashboard HUD, ANPR Registry, Copilot queries, and video analysis summary components. | `open` | |
| **I-04** | TN55CZ5446 on the silver MPV and KA01MW4498 on the yellow SUV are legible but absent from the live Registry. The dark SUV appears twice as HREC25L8 and HR51AZ3919. Wrong reads TN53CA3885 and KA0MNA61 appear on vehicles without a visible plate. Average OCR time is about 4.6 seconds per plate. | Live playback Registry inspection; missing expected statutory plates and presence of spurious / duplicated OCR reads. | `open` | |
| **I-05** | Uploaded footage runs at 1–4 FPS during playback and detection boxes lag. | Playback framerate degradation during client-side and backend inference loops. | `open` | |
| **I-06** | A giant #118 car envelope box covering most of the scene still appears around 0:25. | Large envelope detection box visible around 0:25 in recorded evaluation footage. | `open` | |
| **I-07** | Registry Ground-Truth Transparency claims 9 vehicles have readable plates while the table shows only 2. | Ground-Truth Transparency UI component in Registry claims 9 vehicles with readable plates while table displays 2. | `open` | |
| **I-08** | Old Copilot replies from earlier sessions appear in the current chat, including timestamps such as 21:38. | Historical chat bubbles and timestamps retained in UI across sessions without fresh session boundary. | `open` | |

---

## Future Issues (I-09 series)

For every new concern provided by the user, append it verbatim below as **I-09a**, **I-09b**, and so on. Never erase or overwrite an earlier issue.

| ID | My words | Evidence | Status | Verification evidence |
|---|---|---|---|---|
| *(None yet)* | | | | |

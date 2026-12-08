import os
import time
import tempfile
import hashlib
import threading
import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.main import app


ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
STREET_CLIP = os.path.join(ROOT_DIR, "samples", "whatsapp_video_2026_09_09_842pm.mp4")


def _make_tiny_synthetic_mp4(path: str, num_frames: int = 8, fps: float = 24.0) -> bytes:
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(path, fourcc, fps, (320, 240))
    for i in range(num_frames):
        frame = np.full((240, 320, 3), (i * 25) % 255, dtype=np.uint8)
        writer.write(frame)
    writer.release()
    with open(path, "rb") as f:
        return f.read()


def test_unified_content_hash_matches_across_upload_and_path():
    """
    Phase 7 reproduction:
    Multipart upload and video_path processing on the identical bytes must
    produce the exact same 16-char SHA-256 content hash.
    """
    if not os.path.exists(STREET_CLIP):
        pytest.skip(f"Missing sample clip: {STREET_CLIP}")

    with open(STREET_CLIP, "rb") as f:
        raw_bytes = f.read()
    expected_hash = hashlib.sha256(raw_bytes).hexdigest()[:16]
    assert expected_hash == "b4fe5506f262a309"

    client = TestClient(app)
    res_path = client.post(
        "/video/analyze",
        json={"video_path": STREET_CLIP, "step_sec": 1.0},
    )
    assert res_path.status_code == 200
    assert res_path.json().get("videoId") == expected_hash

    from app.main import compute_video_content_hash
    assert compute_video_content_hash(file_path=STREET_CLIP) == expected_hash
    assert compute_video_content_hash(raw_bytes=raw_bytes) == expected_hash


def test_durable_media_upload_and_range_serving():
    """
    Phase 5 reproduction:
    Uploaded clip must be saved to durable server-side storage and served with HTTP Range (206).
    """
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_vid = os.path.join(tmpdir, "range_test_clip.mp4")
        raw_bytes = _make_tiny_synthetic_mp4(tmp_vid, num_frames=10, fps=24.0)
        expected_hash = hashlib.sha256(raw_bytes).hexdigest()[:16]

        client = TestClient(app)
        res = client.post(
            "/media/upload",
            files={"file": ("range_test_clip.mp4", raw_bytes, "video/mp4")},
        )
        assert res.status_code == 200, f"Expected 200 from /media/upload, got {res.status_code}: {res.text}"
        body = res.json()
        assert body["clipHash"] == expected_hash
        assert body["mediaUrl"] == f"/api/vision/media/{expected_hash}.mp4"
        assert abs(float(body["fps"]) - 24.0) < 1.0

        media_id = f"{expected_hash}.mp4"
        full_res = client.get(f"/media/{media_id}")
        assert full_res.status_code == 200
        assert full_res.headers.get("accept-ranges") == "bytes"
        assert full_res.content == raw_bytes

        range_res = client.get(f"/media/{media_id}", headers={"Range": "bytes=0-127"})
        assert range_res.status_code == 206
        assert range_res.headers.get("content-range") == f"bytes 0-127/{len(raw_bytes)}"
        assert range_res.content == raw_bytes[:128]

        # Reject path traversal / arbitrary paths
        bad_res = client.get("/media/../../etc/passwd")
        assert bad_res.status_code in (400, 404)


def test_background_analysis_nonblocking_idempotent_and_health_responsive():
    """
    Phase 4 reproduction:
    Starting background analysis must return immediately with a stable ID,
    deduplicate duplicate requests for the same (camera_id, clip_hash, pipeline_version),
    keep /health responsive while executing, and reach completed status.
    """
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_vid = os.path.join(tmpdir, "bg_job_clip.mp4")
        raw_bytes = _make_tiny_synthetic_mp4(tmp_vid, num_frames=12, fps=60.0)

        client = TestClient(app)
        up = client.post(
            "/media/upload",
            files={"file": ("bg_job_clip.mp4", raw_bytes, "video/mp4")},
        )
        assert up.status_code == 200
        clip_hash = up.json()["clipHash"]
        cam_id = f"cam-pytest-{int(time.time() * 1000)}"

        t0 = time.monotonic()
        start1 = client.post(
            "/video/analyze/start",
            json={
                "camera_id": cam_id,
                "camera_name": "Pytest Native 60fps",
                "clip_hash": clip_hash,
                "pipeline_version": "v1-yolo-anpr",
                "step_sec": 0.5,
            },
        )
        elapsed = time.monotonic() - t0
        assert start1.status_code in (200, 202)
        assert elapsed < 2.0, f"/video/analyze/start blocked for {elapsed:.2f}s"
        j1 = start1.json()
        job_id = j1.get("jobId")
        analysis_id = j1.get("analysisId")
        assert job_id
        assert analysis_id
        assert j1["status"] in ("queued", "running", "completed")

        # Duplicate start request must return same jobId / analysisId
        start2 = client.post(
            "/video/analyze/start",
            json={
                "camera_id": cam_id,
                "camera_name": "Pytest Native 60fps",
                "clip_hash": clip_hash,
                "pipeline_version": "v1-yolo-anpr",
                "step_sec": 0.5,
            },
        )
        assert start2.status_code in (200, 202)
        j2 = start2.json()
        assert j2["jobId"] == job_id
        assert j2["analysisId"] == analysis_id

        # /health must respond fast while job runs/completes
        h_t0 = time.monotonic()
        h = client.get("/health")
        assert h.status_code == 200
        assert (time.monotonic() - h_t0) < 0.5

        # Poll until completed
        final_status = None
        for _ in range(120):
            st = client.get(f"/video/analyze/status/{job_id}?include_result=true")
            assert st.status_code == 200
            body = st.json()
            assert body["status"] in ("queued", "running", "completed", "failed")
            if body["status"] in ("completed", "failed"):
                final_status = body
                break
            time.sleep(0.25)

        assert final_status is not None and final_status["status"] == "completed", f"Unexpected final job state: {final_status}"
        assert final_status["progressPct"] == 100
        assert abs(float(final_status["result"]["fps"]) - 60.0) < 1.0


def test_worker_failure_transitions_to_failed_cleanly_and_health_stays_up(monkeypatch):
    """
    1. Corrupt uploads must be rejected cleanly with HTTP 400 (never saved as broken media).
    2. An unhandled exception inside the background analysis worker must transition the job
       to 'failed' with an error message without crashing the service or blocking /health.
    """
    client = TestClient(app)
    bad_up = client.post(
        "/media/upload",
        files={"file": ("corrupt_clip.mp4", b"not-a-valid-mp4-binary-payload", "video/mp4")},
    )
    assert bad_up.status_code == 400

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_vid = os.path.join(tmpdir, "worker_err_clip.mp4")
        raw_bytes = _make_tiny_synthetic_mp4(tmp_vid, num_frames=8, fps=24.0)
        good_up = client.post(
            "/media/upload",
            files={"file": ("worker_err_clip.mp4", raw_bytes, "video/mp4")},
        )
        assert good_up.status_code == 200
        clip_hash = good_up.json()["clipHash"]

        import app.services.video_jobs as vj

        def _failing_worker(*args, **kwargs):
            raise RuntimeError("Simulated background decode failure")

        monkeypatch.setattr(vj, "run_video_analysis_sync", _failing_worker)

        cam_id = f"cam-err-{int(time.time() * 1000)}"
        start_res = client.post(
            "/video/analyze/start",
            json={
                "camera_id": cam_id,
                "camera_name": "Worker Error Camera",
                "clip_hash": clip_hash,
                "pipeline_version": f"v1-err-{int(time.time() * 1000)}",
                "step_sec": 0.5,
            },
        )
        assert start_res.status_code in (200, 202)
        job_id = start_res.json()["jobId"]

        final_state = None
        for _ in range(40):
            st = client.get(f"/video/analyze/status/{job_id}")
            assert st.status_code == 200
            body = st.json()
            if body["status"] in ("completed", "failed"):
                final_state = body
                break
            time.sleep(0.1)

        assert final_state is not None
        assert final_state["status"] == "failed"
        assert "Simulated background decode failure" in str(final_state.get("error", ""))
        assert client.get("/health").status_code == 200


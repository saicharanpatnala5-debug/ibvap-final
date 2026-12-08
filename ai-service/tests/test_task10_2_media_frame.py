import os
import tempfile
import hashlib
import cv2
import numpy as np
from fastapi.testclient import TestClient

from app.main import app


def _make_colored_timeline_mp4(path: str, fps: float = 10.0, total_seconds: float = 12.0) -> bytes:
    """
    Create a clip where each second has a distinct BGR color so frame extraction
    can prove chronologically accurate frame seeking:
      t=0..2s:  blue
      t=5..6s:  green
      t=9..12s: red
    """
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(path, fourcc, fps, (320, 240))
    total_frames = int(fps * total_seconds)
    for i in range(total_frames):
        sec = i / fps
        if sec < 3.0:
            color = (220, 30, 30)  # Blue in BGR
        elif sec < 7.0:
            color = (30, 220, 30)  # Green in BGR
        else:
            color = (30, 30, 220)  # Red in BGR
        frame = np.full((240, 320, 3), color, dtype=np.uint8)
        writer.write(frame)
    writer.release()
    with open(path, "rb") as f:
        return f.read()


def test_extract_media_frame_at_requested_timestamp_and_reject_invalid_range():
    """
    Phase 2 & 8 reproduction:
    - GET /media/{media_id}/frame?t=5.5 returns the frame near 5.5s (green).
    - GET /media/{clip_hash}/frame?t=10.0 returns the frame near 10.0s (red).
    - Out-of-range timestamps (t=-1 or t=25.0 on a 12s clip) return HTTP 400.
    """
    with tempfile.TemporaryDirectory() as tmpdir:
        vid_path = os.path.join(tmpdir, "timeline_probe.mp4")
        raw_bytes = _make_colored_timeline_mp4(vid_path, fps=10.0, total_seconds=12.0)
        clip_hash = hashlib.sha256(raw_bytes).hexdigest()[:16]

        client = TestClient(app)
        up = client.post("/media/upload", files={"file": ("timeline_probe.mp4", raw_bytes, "video/mp4")})
        assert up.status_code == 200
        media_id = up.json()["mediaId"]

        res_5_5 = client.get(f"/media/{media_id}/frame", params={"t": 5.5})
        assert res_5_5.status_code == 200
        body_5_5 = res_5_5.json()
        assert body_5_5["clipHash"] == clip_hash
        assert abs(body_5_5["actualTimeSec"] - 5.5) <= 0.35
        assert body_5_5["frameBase64"].startswith("data:image/jpeg;base64,")

        import base64 as _b64
        jpg_5_5 = np.frombuffer(_b64.b64decode(body_5_5["frameBase64"].split(",", 1)[1]), dtype=np.uint8)
        img_5_5 = cv2.imdecode(jpg_5_5, cv2.IMREAD_COLOR)
        b5, g5, r5 = img_5_5.mean(axis=(0, 1))
        assert g5 > 150 and g5 > b5 + 80 and g5 > r5 + 80

        res_10 = client.get(f"/media/{clip_hash}/frame", params={"t": 10.0})
        assert res_10.status_code == 200
        body_10 = res_10.json()
        assert abs(body_10["actualTimeSec"] - 10.0) <= 0.35

        jpg_10 = np.frombuffer(_b64.b64decode(body_10["frameBase64"].split(",", 1)[1]), dtype=np.uint8)
        img_10 = cv2.imdecode(jpg_10, cv2.IMREAD_COLOR)
        b10, g10, r10 = img_10.mean(axis=(0, 1))
        assert r10 > 150 and r10 > b10 + 80 and r10 > g10 + 80

        # Negative and out-of-range timestamps must be rejected
        res_neg = client.get(f"/media/{clip_hash}/frame", params={"t": -2.0})
        assert res_neg.status_code == 400

        res_oob = client.get(f"/media/{clip_hash}/frame", params={"t": 45.0})
        assert res_oob.status_code == 400

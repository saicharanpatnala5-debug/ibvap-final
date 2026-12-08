import http.server
import socketserver
import threading
import time
import cv2
import numpy as np
from fastapi.testclient import TestClient

from app.main import app, source_manager
from app.services.video_source import sanitize_stream_url


class _MockMjpegHandler(http.server.BaseHTTPRequestHandler):
    frame_jpeg: bytes = b""

    def do_GET(self):
        if self.path != "/live.mjpg":
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
        self.end_headers()
        try:
            for _ in range(40):
                chunk = (
                    b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                    + str(len(self.frame_jpeg)).encode("ascii")
                    + b"\r\n\r\n"
                    + self.frame_jpeg
                    + b"\r\n"
                )
                self.wfile.write(chunk)
                self.wfile.flush()
                time.sleep(0.05)
        except Exception:
            pass

    def log_message(self, format, *args):
        return


def test_stream_validation_classifies_errors_and_redacts_credentials():
    assert sanitize_stream_url("rtsp://admin:SuperSecret123@192.168.1.50:554/stream") == "rtsp://***:***@192.168.1.50:554/stream"

    client = TestClient(app)

    # 1. Invalid scheme
    bad_scheme = client.post("/streams/validate", json={"url": "ftp://192.168.1.10/cam"})
    assert bad_scheme.status_code == 200
    assert bad_scheme.json()["valid"] is False
    assert bad_scheme.json()["errorCode"] == "INVALID_URL"

    # 2. Cloud metadata SSRF rejection
    ssrf = client.post("/streams/validate", json={"url": "http://169.254.169.254/latest/meta-data"})
    assert ssrf.status_code == 200
    assert ssrf.json()["valid"] is False
    assert ssrf.json()["errorCode"] == "INVALID_URL"

    # 3. Unreachable RTSP endpoint must never leak password
    unreach = client.post("/streams/validate", json={"url": "rtsp://admin:TopSecret99@127.0.0.1:18649/cam1"})
    assert unreach.status_code == 200
    body = unreach.json()
    assert body["valid"] is False
    assert body["reachable"] is False
    assert body["errorCode"] in ("UNREACHABLE", "TIMEOUT")
    assert "TopSecret99" not in body.get("message", "")


def test_source_lifecycle_bounded_queue_ws_mjpeg_and_cleanup():
    # Build synthetic local MJPEG test stream so TestClient exercises real ActiveVideoSource capture->queue->YOLO->WS->MJPEG
    img = np.zeros((240, 320, 3), dtype=np.uint8)
    img[:, :] = (40, 80, 120)
    ok, enc = cv2.imencode(".jpg", img)
    assert ok
    _MockMjpegHandler.frame_jpeg = enc.tobytes()

    class _ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
        allow_reuse_address = True
        daemon_threads = True

    srv = _ReusableTCPServer(("127.0.0.1", 0), _MockMjpegHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    try:
        with TestClient(app) as client:
            stream_url = f"http://camuser:SecretPass@{ '127.0.0.1' }:{port}/live.mjpg"
            val_res = client.post("/streams/validate", json={"url": stream_url})
            assert val_res.status_code == 200
            v = val_res.json()
            assert v["valid"] is True
            assert v["reachable"] is True
            assert v["width"] == 320
            assert v["height"] == 240

            src_res = client.post(
                "/sources",
                data={"source_id": "cam-test-stream-1", "source_type": "stream", "source_url": stream_url},
            )
            assert src_res.status_code == 200
            s = src_res.json()
            assert s["source_id"] == "cam-test-stream-1"
            assert "SecretPass" not in s["source_url"]
            assert s["ws_url"] == "/api/vision/ws/cam-test-stream-1"
            assert s["stream_url"] == "/api/vision/stream/cam-test-stream-1"

            # Wait briefly for capture->queue->process to emit at least 1 frame
            deadline = time.time() + 8.0
            got_frame = False
            while time.time() < deadline:
                fr = client.get("/frame/cam-test-stream-1")
                if fr.status_code == 200 and len(fr.content) > 100:
                    got_frame = True
                    break
                time.sleep(0.15)
            assert got_frame, "ActiveVideoSource never produced a live JPEG frame from stream"

            st = client.get("/state/cam-test-stream-1")
            assert st.status_code == 200
            payload = st.json()
            assert payload["frame_index"] >= 1
            assert payload["stats"] is not None
            assert payload["stats"]["frames_processed"] >= 1
            assert "currently_visible" in payload["stats"]
            assert "unique_tracked" in payload["stats"]
            assert "total_frame_detections" in payload["stats"]

            # WebSocket connection should immediately deliver current state without loop errors
            with client.websocket_connect("/ws/cam-test-stream-1") as ws:
                msg = ws.receive_json()
                assert msg["frame_index"] >= 1
                ws.send_text("ping")
                assert ws.receive_text() == "pong"

            # Delete must stop source and clean up active_sources_count
            del_res = client.delete("/sources/cam-test-stream-1")
            assert del_res.status_code == 200
            assert source_manager.get_source("cam-test-stream-1") is None
            assert client.get("/frame/cam-test-stream-1").status_code == 404
    finally:
        source_manager.shutdown_all()
        srv.shutdown()
        srv.server_close()

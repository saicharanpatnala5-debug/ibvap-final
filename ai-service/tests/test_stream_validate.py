from fastapi.testclient import TestClient

from app.main import app


def test_unreachable_rtsp_stream_fails_validation():
    client = TestClient(app)
    res = client.post(
        "/streams/validate",
        json={"url": "rtsp://127.0.0.1:18599/live/unreachable-checkpoint"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["valid"] is False
    assert body["reachable"] is False
    assert body["status"] in ("unreachable", "error")

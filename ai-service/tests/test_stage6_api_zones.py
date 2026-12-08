from fastapi.testclient import TestClient

from app.main import app, source_manager
from app.services.zones import ZoneBreachMonitor


class _StubVideoSource:
    def __init__(self, source_id: str):
        self.source_id = source_id
        self.zone_monitor = ZoneBreachMonitor()

    def update_zones(self, zones):
        self.zone_monitor.set_zones(zones)


def test_source_zone_sync_and_list_endpoints():
    client = TestClient(app)
    stub = _StubVideoSource("cam-stage6-zone-api")

    # Ensure 404 for unknown source
    missing_res = client.get("/sources/cam-does-not-exist/zones")
    assert missing_res.status_code == 404

    source_manager.sources[stub.source_id] = stub

    try:
        # Invalid body rejected cleanly
        bad_res = client.post(
            f"/sources/{stub.source_id}/zones",
            json={"zones": "not-a-list"},
        )
        assert bad_res.status_code == 400

        # Core Service compatible payload with polygon, active, RESTRICTED, dwellThresholdSec
        payload = {
            "zones": [
                {
                    "id": "z-alpha",
                    "name": "Alpha Gate Restricted",
                    "type": "RESTRICTED",
                    "active": True,
                    "dwellThresholdSec": 4.0,
                    "alertOnClasses": ["person", "car"],
                    "polygon": [
                        {"x": 0.2, "y": 0.2},
                        {"x": 0.8, "y": 0.2},
                        {"x": 0.8, "y": 0.8},
                        {"x": 0.2, "y": 0.8},
                    ],
                },
                {
                    "id": "z-disabled",
                    "name": "Disabled Zone",
                    "type": "restricted_zone",
                    "enabled": False,
                    "points": [
                        {"x": 0.1, "y": 0.1},
                        {"x": 0.3, "y": 0.1},
                        {"x": 0.3, "y": 0.3},
                    ],
                },
            ]
        }
        post_res = client.post(f"/sources/{stub.source_id}/zones", json=payload)
        assert post_res.status_code == 200
        post_body = post_res.json()
        assert post_body["status"] == "ok"
        assert post_body["source_id"] == stub.source_id
        assert post_body["enabled_zones"] == 1

        get_res = client.get(f"/sources/{stub.source_id}/zones")
        assert get_res.status_code == 200
        get_body = get_res.json()
        assert len(get_body["zones"]) == 1
        assert get_body["zones"][0]["id"] == "z-alpha"
        assert get_body["zones"][0]["cameraId"] == stub.source_id
        assert get_body["zones"][0]["type"] == "polygon"
        assert get_body["zones"][0]["dwellThresholdSec"] == 4.0
        assert get_body["zones"][0]["enabled"] is True

        list_res = client.get("/zones")
        assert list_res.status_code == 200
        list_body = list_res.json()
        matched = [s for s in list_body["sources"] if s["source_id"] == stub.source_id]
        assert len(matched) == 1
        assert matched[0]["enabled_zones"] == 1
    finally:
        source_manager.sources.pop(stub.source_id, None)

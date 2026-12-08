import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services.weapon_detector import WeaponDetector
from app.models.schemas import BoundingBox, TrackedEntity, VirtualZone, Point


class _FakeTensorScalar:
    def __init__(self, val):
        self._val = val

    def item(self):
        return self._val


class _FakeXYXY:
    def __init__(self, coords):
        self._coords = np.array(coords, dtype=np.float32)

    def cpu(self):
        return self

    def numpy(self):
        return self._coords


class _FakeBox:
    def __init__(self, cls_id: int, conf: float, xyxy: list[float]):
        self.cls = [_FakeTensorScalar(cls_id)]
        self.conf = [_FakeTensorScalar(conf)]
        self.xyxy = [_FakeXYXY(xyxy)]


class _FakeResult:
    def __init__(self, boxes):
        self.boxes = boxes


class MockWeaponModel:
    """Test-only mock Ultralytics model injected inside unit tests (never in production code)."""

    def __init__(self):
        self.queued_boxes: list[_FakeBox] = []

    def queue_norm_box(self, cls_id: int, conf: float, norm_box: BoundingBox, w: int = 640, h: int = 480):
        x1 = norm_box.x * w
        y1 = norm_box.y * h
        x2 = (norm_box.x + norm_box.width) * w
        y2 = (norm_box.y + norm_box.height) * h
        self.queued_boxes.append(_FakeBox(cls_id, conf, [x1, y1, x2, y2]))

    def predict(self, source=None, conf=0.45, imgsz=640, verbose=False):
        if not self.queued_boxes or (source is not None and source.shape[1] < 640):
            return [_FakeResult([])]
        out = list(self.queued_boxes)
        self.queued_boxes.clear()
        return [_FakeResult(out)]


@pytest.fixture
def clean_detector():
    detector = WeaponDetector()
    detector.reset()
    mock_model = MockWeaponModel()
    detector.model = mock_model
    detector.is_loaded = True
    detector.enabled = True
    return detector, mock_model


def test_missing_weights_reports_unavailable_and_refuses_activation():
    det = WeaponDetector()
    assert det.enabled is False
    assert det.is_loaded is False
    assert det.status_label == "UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED"
    assert det.set_enabled(True) is False
    assert det.enabled is False

    client = TestClient(app)
    st = client.get("/weapons/status")
    assert st.status_code == 200
    st_json = st.json()
    assert st_json["status"] == "unavailable"
    assert st_json["operational"] is False
    assert "MODEL WEIGHTS NOT CONFIGURED" in st_json["message"]

    tog = client.post("/weapons/toggle", json={"enabled": True})
    assert tog.status_code == 200
    assert tog.json()["operational"] is False
    assert tog.json()["enabled"] is False
    assert "MODEL WEIGHTS NOT CONFIGURED" in tog.json()["message"]


def test_feature_flag_off_returns_empty():
    detector = WeaponDetector()
    mock_model = MockWeaponModel()
    mock_model.queue_norm_box(0, 0.85, BoundingBox(x=0.4, y=0.4, width=0.1, height=0.1))
    detector.model = mock_model
    detector.is_loaded = True
    detector.enabled = False

    dummy_frame = np.zeros((480, 640, 3), dtype=np.uint8)
    res = detector.process_frame(dummy_frame, entities=[], timestamp_sec=1.0)
    assert res == [], "Weapon detector must return empty list when disabled"


def test_consecutive_frame_temporal_hysteresis(clean_detector):
    detector, mock_model = clean_detector
    dummy_frame = np.zeros((480, 640, 3), dtype=np.uint8)
    bbox = BoundingBox(x=0.4, y=0.4, width=0.1, height=0.1)

    for frame_idx in range(1, 6):
        mock_model.queue_norm_box(0, 0.85, bbox)
        results = detector.process_frame(dummy_frame, entities=[], timestamp_sec=float(frame_idx))
        assert len(results) == 1, f"Frame {frame_idx} should produce 1 candidate"
        cand = results[0]

        if frame_idx < 5:
            assert cand.isConsecutiveConfirmed is False
            assert cand.consecutiveHits == frame_idx
        else:
            assert cand.isConsecutiveConfirmed is True
            assert cand.consecutiveHits == 5


def test_nearest_person_linking_and_no_demographic_or_role_bias(clean_detector):
    detector, mock_model = clean_detector
    dummy_frame = np.zeros((480, 640, 3), dtype=np.uint8)
    mock_model.queue_norm_box(0, 0.88, BoundingBox(x=0.42, y=0.42, width=0.06, height=0.06))

    person_10 = TrackedEntity(
        id=10,
        class_name="person",
        confidence=90,
        bbox=BoundingBox(x=0.40, y=0.35, width=0.08, height=0.25),
    )
    person_20 = TrackedEntity(
        id=20,
        class_name="person",
        confidence=92,
        bbox=BoundingBox(x=0.75, y=0.70, width=0.10, height=0.20),
    )

    results = detector.process_frame(dummy_frame, entities=[person_10, person_20], timestamp_sec=1.0)
    assert len(results) == 1
    cand = results[0]

    assert cand.nearestPersonTrackId == 10
    assert "candidate near person #10" in cand.label.lower()

    label_lower = cand.label.lower()
    for term in ["armed", "attacker", "hostile", "gunman", "threat", "terrorist", "suspect"]:
        assert term not in label_lower

    assert person_10.class_name == "person"
    assert person_20.class_name == "person"


def test_friendly_forces_zone_suppression(clean_detector):
    detector, mock_model = clean_detector
    dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    mock_model.queue_norm_box(0, 0.90, BoundingBox(x=0.15, y=0.15, width=0.06, height=0.06), w=1280, h=720)

    guard_zone = VirtualZone(
        id="zone-guard-1",
        cameraId="cam-1",
        name="Main Security Guard Post (Authorized)",
        type="polygon",
        points=[
            Point(x=0.10, y=0.10),
            Point(x=0.30, y=0.10),
            Point(x=0.30, y=0.30),
            Point(x=0.10, y=0.30),
        ],
    )

    results = detector.process_frame(dummy_frame, entities=[], timestamp_sec=1.0, zones=[guard_zone])
    assert len(results) == 1
    cand = results[0]
    assert cand.isFriendlyZoneSuppressed is True
    assert cand.suppressionReason is not None
    assert "Authorized security post" in cand.suppressionReason


def test_friendly_forces_time_window_suppression(clean_detector):
    detector, mock_model = clean_detector
    dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    detector.set_friendly_time_windows([(10.0, 20.0)])

    mock_model.queue_norm_box(0, 0.90, BoundingBox(x=0.5, y=0.5, width=0.06, height=0.06), w=1280, h=720)
    res_inside = detector.process_frame(dummy_frame, entities=[], timestamp_sec=15.0)
    assert len(res_inside) == 1
    assert res_inside[0].isFriendlyZoneSuppressed is True
    assert "Authorized patrol time window" in res_inside[0].suppressionReason

    detector.reset()
    mock_model.queue_norm_box(0, 0.90, BoundingBox(x=0.5, y=0.5, width=0.06, height=0.06), w=1280, h=720)
    res_outside = detector.process_frame(dummy_frame, entities=[], timestamp_sec=25.0)
    detector.set_friendly_time_windows([])
    assert len(res_outside) == 1
    assert res_outside[0].isFriendlyZoneSuppressed is False
    assert res_outside[0].suppressionReason is None


def test_unassociated_weapon_candidate(clean_detector):
    detector, mock_model = clean_detector
    dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    mock_model.queue_norm_box(2, 0.78, BoundingBox(x=0.1, y=0.1, width=0.06, height=0.06), w=1280, h=720)

    person = TrackedEntity(
        id=99,
        class_name="person",
        confidence=85,
        bbox=BoundingBox(x=0.8, y=0.8, width=0.1, height=0.15),
    )

    results = detector.process_frame(dummy_frame, entities=[person], timestamp_sec=1.0)
    assert len(results) == 1
    assert results[0].nearestPersonTrackId is None
    assert "unassociated" in results[0].label.lower()

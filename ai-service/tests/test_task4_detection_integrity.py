import pytest
from app.models.schemas import BoundingBox
from app.services.detector import SurveillanceDetector
from app.services.tracking_manager import TrackRecord

def test_giant_envelope_box_suppression():
    detector = SurveillanceDetector()
    # Simulate a compact car and a giant hallucinated vehicle box overlapping it
    # Tight vehicle: x: 0.140, y: 0.350, w: 0.065, h: 0.169 (area: ~0.011)
    tight_bbox = BoundingBox(x=0.140, y=0.350, width=0.065, height=0.169)
    # Giant hallucinated box enclosing the tight box: x: 0.120, y: 0.200, w: 0.317, h: 0.670 (area: ~0.212)
    giant_bbox = BoundingBox(x=0.120, y=0.200, width=0.317, height=0.670)

    detections = [
        {"class": "car", "conf": 0.88, "bbox": tight_bbox},
        {"class": "truck", "conf": 0.72, "bbox": giant_bbox},
    ]

    filtered = detector._filter_duplicate_vehicles(detections)
    # The giant box must be suppressed by IoS suppression; tight box must remain
    assert len(filtered) == 1
    assert filtered[0]["class"] == "car"
    assert filtered[0]["bbox"] == tight_bbox

def test_phantom_motorcycle_and_person_reflection_suppression():
    detector = SurveillanceDetector()
    # Dark SUV hull: x: 0.300, y: 0.400, w: 0.250, h: 0.350 (footpoint at y = 0.750)
    suv_bbox = BoundingBox(x=0.300, y=0.400, width=0.250, height=0.350)

    # Phantom person floating inside SUV windshield/hood (y: 0.420 to 0.520, footpoint at 0.520, doesn't reach 0.750)
    phantom_person = BoundingBox(x=0.350, y=0.420, width=0.060, height=0.100)

    # Phantom motorcycle inside SUV body (footpoint at 0.570)
    phantom_bike = BoundingBox(x=0.380, y=0.450, width=0.080, height=0.120)

    # Real pedestrian standing next to car on pavement (footpoint at y = 0.770 >= 0.750 - 0.04)
    real_person = BoundingBox(x=0.220, y=0.500, width=0.070, height=0.270)

    detections = [
        {"class": "car", "conf": 0.92, "bbox": suv_bbox},
        {"class": "person", "conf": 0.55, "bbox": phantom_person},
        {"class": "motorcycle", "conf": 0.50, "bbox": phantom_bike},
        {"class": "person", "conf": 0.80, "bbox": real_person},
    ]

    filtered = detector._filter_duplicate_vehicles(detections)
    classes = [d["class"] for d in filtered]
    boxes = [d["bbox"] for d in filtered]

    # Phantom person and motorcycle must be suppressed
    assert "motorcycle" not in classes
    assert phantom_person not in boxes
    # Real person and SUV must remain
    assert "car" in classes
    assert real_person in boxes

def test_two_wheeler_rider_fusion_deduplication():
    detector = SurveillanceDetector()
    # Person riding motorcycle:
    # Bike: x: 0.500, y: 0.500, w: 0.100, h: 0.200
    # Rider: x: 0.510, y: 0.420, w: 0.080, h: 0.180
    raw_detections = [
        {"class": "motorcycle", "conf": 0.85, "bbox": BoundingBox(x=0.500, y=0.500, width=0.100, height=0.200)},
        {"class": "person", "conf": 0.78, "bbox": BoundingBox(x=0.510, y=0.420, width=0.080, height=0.180)},
    ]

    mapped = detector._map_indian_traffic_classes(raw_detections, frame_w=1280, frame_h=720)
    # Must yield exactly 1 unified two-wheeler entity, not duplicate rider + bike
    assert len(mapped) == 1
    assert mapped[0]["class"] == "two-wheeler"
    assert mapped[0].get("is_rider") is True

def test_tracker_outlier_box_smoothing_guard():
    # Verify that a massive outlier box does not distort a smoothed track bounding box
    track = TrackRecord(
        track_id=1,
        initial_class="car",
        initial_box=BoundingBox(x=0.140, y=0.350, width=0.065, height=0.169),
        confidence=90,
        timestamp=10.0
    )
    track.hits = 5  # Established track

    # Giant candidate box (area > 3.2x original)
    giant_candidate = BoundingBox(x=0.120, y=0.200, width=0.317, height=0.670)
    initial_bbox = BoundingBox(x=track.smoothed_box.x, y=track.smoothed_box.y, width=track.smoothed_box.width, height=track.smoothed_box.height)
    track.update(
        new_box=giant_candidate,
        detected_class="car",
        confidence=70,
        timestamp=11.0,
        frame_width=1280,
        frame_height=720
    )

    # Box should NOT expand to giant area
    curr_area = track.smoothed_box.width * track.smoothed_box.height
    orig_area = initial_bbox.width * initial_bbox.height
    assert curr_area < orig_area * 2.0, f"Track area expanded excessively: {curr_area} vs {orig_area}"

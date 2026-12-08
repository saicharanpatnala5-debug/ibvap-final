import math
import numpy as np
from app.models.schemas import ANPRResult, BoundingBox
from app.services.anpr import (
    PlateValidator,
    PlateVotingTracker,
    deskew_plate,
    detect_image_plates,
    is_incomplete_plate_fragment,
    is_non_plate_placeholder,
)
from app.services.video_jobs import _build_discovered_plates


def test_unified_indian_plate_vectors_and_non_corruption():
    valid_vectors = [
        ("TN55CZ5446", "standard"),
        ("KA01MW4498", "standard"),
        ("HR51AZ3919", "standard"),
        ("KA03S453", "standard"),
        ("KA51AB130", "standard"),
        ("DL1C123", "standard"),
        ("22BH1234AB", "bharat"),
    ]
    for plate, expected_fmt in valid_vectors:
        info = PlateValidator.validate_indian_registration(plate)
        assert info["is_valid"] is True, f"Expected {plate} to be valid"
        assert info["format_type"] == expected_fmt
        assert PlateValidator.position_aware_correction(plate) == plate, f"Must not corrupt valid plate {plate}"

    # Optical OCR repairs must preserve 3-digit tails without corrupting series letters
    assert PlateValidator.position_aware_correction("KA51ABI30") == "KA51AB130"
    assert PlateValidator.position_aware_correction("0L01AB1234") == "DL01AB1234"
    assert PlateValidator.position_aware_correction("0L1C123") == "DL1C123"

    # Reject synthetic placeholders & incomplete/invalid 1-2 digit reads
    from app.services.anpr import determine_recognition_state
    assert is_non_plate_placeholder("UNREADBE") is True
    assert is_incomplete_plate_fragment("KA51ABK51") is True
    assert determine_recognition_state("KA51ABK51", 90.0, True, vote_count=2)[0] == "NEEDS_REVIEW"
    # Clipped partial fragments must stay untouched as incomplete candidates
    assert PlateValidator.position_aware_correction("HR51AZ39") == "HR51AZ39"
    assert is_incomplete_plate_fragment("KA01MV") is True
    assert is_incomplete_plate_fragment("HR51AZ39") is True


def test_plate_voting_no_nan_when_char_consensus_is_synthesized():
    voter = PlateVotingTracker(required_votes=2)
    r1 = ANPRResult(
        plateText="KA01MW4499",
        rawOcrText="KA01MW4499",
        confidence=88.0,
        isReadable=True,
        isValidFormat=True,
        ocrModel="Awiros ANPR-OCR (PP-OCRv5)",
    )
    r2 = ANPRResult(
        plateText="KA01MZ4498",
        rawOcrText="KA01MZ4498",
        confidence=89.0,
        isReadable=True,
        isValidFormat=True,
        ocrModel="Awiros ANPR-OCR (PP-OCRv5)",
    )
    r3 = ANPRResult(
        plateText="KA01KW4498",
        rawOcrText="KA01KW4498",
        confidence=90.0,
        isReadable=True,
        isValidFormat=True,
        ocrModel="Awiros ANPR-OCR (PP-OCRv5)",
    )
    voter.add_reading(7, r1, timestamp=1.0)
    voter.add_reading(7, r2, timestamp=1.5)
    consensus = voter.add_reading(7, r3, timestamp=2.0)

    best = consensus or voter.get_best_guess(7)
    assert best is not None
    assert best.plateText == "KA01MW4498"
    assert math.isfinite(best.confidence) and best.confidence > 80.0


def test_deskew_plate_handles_dark_background_polarity():
    dark_ev = np.full((60, 200), 20, dtype=np.uint8)
    dark_ev[18:42, 30:170] = 240
    out = deskew_plate(dark_ev)
    assert out.shape == dark_ev.shape


def test_discovered_plates_never_merge_distinct_vehicles_sharing_rto_prefix():
    frames = [
        {
            "timestamp": 1.0,
            "objects": [
                {
                    "id": 10,
                    "class": "car",
                    "anpr": {
                        "plateText": "KA01MW4498",
                        "isReadable": True,
                        "confidence": 96.0,
                        "isValidFormat": True,
                        "isIncompleteCandidate": False,
                        "recognitionState": "CONFIRMED",
                    },
                }
            ],
        },
        {
            "timestamp": 2.2,
            "objects": [
                {
                    "id": 11,
                    "class": "car",
                    "anpr": {
                        "plateText": "KA01MJ7721",
                        "isReadable": True,
                        "confidence": 94.0,
                        "isValidFormat": True,
                        "isIncompleteCandidate": False,
                        "recognitionState": "CONFIRMED",
                    },
                }
            ],
        },
    ]
    discovered = _build_discovered_plates(frames)
    plates = {d["plateNumber"] for d in discovered}
    assert plates == {"KA01MW4498", "KA01MJ7721"}


def test_detect_image_plates_uses_stateless_static_vehicles():
    class _StaticDetector:
        def __init__(self):
            self.model = object()
            self.process_frame_called = False

        def detect_static_vehicles(self, _img):
            return [{"class": "car", "bbox": BoundingBox(x=0.1, y=0.1, width=0.5, height=0.5)}]

        def process_frame(self, _img, timestamp_sec=0.0):
            self.process_frame_called = True
            return [], []

    det = _StaticDetector()
    img = np.zeros((180, 320, 3), dtype=np.uint8)
    detect_image_plates(img, detector=det)
    assert det.process_frame_called is False

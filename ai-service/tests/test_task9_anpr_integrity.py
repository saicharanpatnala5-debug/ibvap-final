"""
Task 9 Targeted Failing Regression Tests:
- Placeholder OCR strings (UNREADBE, UNRADEBE, NREAULE, UNREA61) are structurally rejected as UNREADABLE (isReadable=False)
- Incomplete candidates (KA01MV at 91.4%, KA01MW4, HR51AZ39, KA01MV66) are NEVER CONFIRMED/TENTATIVE -> NEEDS_REVIEW
- Full 3-4 digit target plates (TN55CZ5446, KA01MW4498, HR51AZ3919, KA03S453) remain CONFIRMED
- PlateVotingTracker.prune removes expired tracks so reused track IDs never inherit stale plates
- Video cache sanitization strips placeholder overlays and preserves monotonic CONFIRMED reads
"""

from app.models.schemas import ANPRResult, BoundingBox
from app.services.anpr import (
    PlateValidator,
    PlateVotingTracker,
    determine_recognition_state,
)
from app.services.tracking_manager import TrackingManager


def test_placeholder_noise_rejected_structurally_without_exposing_plate_text():
    for raw in ["UNREADBE", "UNRADEBE", "NREAULE", "UNREA61", "UNBE", "KA55"]:
        state, status = determine_recognition_state(
            plate_text=raw,
            confidence=62.9,
            is_valid_format=False,
            char_confs=[62.9] * len(raw),
            vote_count=1,
        )
        assert state == "UNREADABLE", f"{raw} must be UNREADABLE, got {state}"
        assert "unreadable" in status.lower()


def test_incomplete_fragments_never_confirmed_or_tentative():
    fragments = [
        ("KA01MV", 91.4),     # Missing trailing registration digits entirely
        ("KA01MW4", 99.7),    # Clipped 1-digit tail
        ("TN55C54", 98.1),    # Clipped 2-digit tail
        ("HR51AZ39", 96.0),   # Clipped 2-digit tail of HR51AZ3919
        ("KA01MV66", 97.5),   # Clipped 2-digit tail of KA01MV662x
    ]
    for plate, conf in fragments:
        vinfo = PlateValidator.validate_indian_registration(plate)
        state, _ = determine_recognition_state(
            plate_text=plate,
            confidence=conf,
            is_valid_format=vinfo["is_valid"],
            char_confs=[conf] * len(plate),
            vote_count=2,
        )
        assert state == "NEEDS_REVIEW", f"Incomplete fragment {plate}@{conf}% must be NEEDS_REVIEW, got {state}"


def test_three_target_plates_and_three_digit_morth_still_confirmed():
    for plate, conf in [("TN55CZ5446", 100.0), ("KA01MW4498", 99.8), ("HR51AZ3919", 100.0), ("KA03S453", 88.0)]:
        vinfo = PlateValidator.validate_indian_registration(plate)
        assert vinfo["is_valid"] is True
        state, status = determine_recognition_state(
            plate_text=plate,
            confidence=conf,
            is_valid_format=True,
            char_confs=[conf] * len(plate),
            vote_count=2,
        )
        assert state == "CONFIRMED", f"Expected {plate} CONFIRMED, got {state} ({status})"


def test_voting_tracker_prune_prevents_cross_vehicle_plate_leakage_on_track_id_reuse():
    voter = PlateVotingTracker(required_votes=2)
    confirmed_res = ANPRResult(
        plateText="TN55CZ5446",
        confidence=100.0,
        isReadable=True,
        isValidFormat=True,
        formatType="standard",
        validationStatus="Confirmed",
        recognitionState="CONFIRMED",
        plateNumber="TN55CZ5446",
        processedAt=1000,
    )
    voter.add_reading(1, confirmed_res)
    voter.add_reading(1, confirmed_res)
    assert voter.is_confirmed(1) is True

    # Simulate Track 1 leaving scene beyond buffer (only Track 24 active now)
    voter.prune({24})
    assert voter.get_confirmed(1) is None, "Pruned track ID 1 must not retain stale TN55CZ5446 for future vehicles"
    assert voter.get_best_guess(1) is None


def test_sanitize_cached_frames_clears_placeholders_and_preserves_confirmed_track_plate():
    from app.services.video_jobs import sanitize_cached_analysis_frames

    raw_frames = [
        {
            "timestamp": 0.6,
            "objects": [
                {
                    "id": 1,
                    "class": "car",
                    "bbox": {"x": 0.5, "y": 0.4, "width": 0.3, "height": 0.5},
                    "anpr": {
                        "plateText": "TN55CZ5446",
                        "confidence": 100.0,
                        "isReadable": True,
                        "isValidFormat": True,
                        "recognitionState": "CONFIRMED",
                        "validationStatus": "Confirmed",
                    },
                }
            ],
        },
        {
            "timestamp": 10.6,
            "objects": [
                {
                    "id": 1,
                    "class": "car",
                    "bbox": {"x": 0.26, "y": 0.69, "width": 0.06, "height": 0.11},
                    "anpr": {
                        "plateText": "TN55C54",
                        "confidence": 98.1,
                        "isReadable": True,
                        "isValidFormat": False,
                        "recognitionState": "NEEDS_REVIEW",
                        "validationStatus": "Needs Review",
                    },
                },
                {
                    "id": 95,
                    "class": "car",
                    "bbox": {"x": 0.64, "y": 0.67, "width": 0.10, "height": 0.26},
                    "anpr": {
                        "plateText": "KA01MV",
                        "confidence": 91.4,
                        "isReadable": True,
                        "isValidFormat": False,
                        "recognitionState": "NEEDS_REVIEW",
                        "validationStatus": "Needs Review",
                    },
                },
            ],
        },
        {
            "timestamp": 13.0,
            "objects": [
                {
                    "id": 103,
                    "class": "car",
                    "bbox": {"x": 0.60, "y": 0.70, "width": 0.04, "height": 0.11},
                    "anpr": {
                        "plateText": "UNRADEBE",
                        "confidence": 62.6,
                        "isReadable": True,
                        "isValidFormat": False,
                        "recognitionState": "UNREADABLE",
                        "validationStatus": "Unreadable",
                    },
                }
            ],
        },
    ]

    sanitized = sanitize_cached_analysis_frames(raw_frames)
    t10_objs = {o["id"]: o for o in sanitized[1]["objects"]}
    # Track 1 must keep its authoritative TN55CZ5446 rather than downgrading to TN55C54 while same track exists
    assert t10_objs[1]["anpr"]["plateText"] == "TN55CZ5446"
    # Incomplete KA01MV preserves rawOcrText for diagnostics and is flagged incomplete
    assert t10_objs[95]["anpr"]["recognitionState"] == "NEEDS_REVIEW"
    assert t10_objs[95]["anpr"]["isIncompleteCandidate"] is True
    assert t10_objs[95]["anpr"]["rawOcrText"] == "KA01MV"
    # Placeholder UNRADEBE must have isReadable=False and empty display plateText
    t13_103 = sanitized[2]["objects"][0]["anpr"]
    assert t13_103["isReadable"] is False
    assert t13_103["plateText"] == ""
    assert t13_103["recognitionState"] == "UNREADABLE"
    assert t13_103["rawOcrText"] == "UNRADEBE"

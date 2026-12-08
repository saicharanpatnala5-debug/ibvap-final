"""
Durable media storage, canonical SHA-256 content hashing, HTTP Range streaming,
and non-blocking background video analysis job execution for IBVAP AI-Service.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

import cv2
import httpx
import numpy as np

from app.config import settings
from app.services.anpr import (
    FastALPREngine,
    PlateValidator,
    determine_recognition_state,
    is_incomplete_plate_fragment,
    is_non_plate_placeholder,
)
from app.services.detector import SurveillanceDetector
from app.services.low_light import compute_frame_luminance

BASE_AI_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ROOT_WORKSPACE = os.path.dirname(BASE_AI_DIR)

UPLOAD_DIR = os.path.abspath(
    os.getenv("IBVAP_UPLOAD_DIR", os.path.join(BASE_AI_DIR, "data", "uploads"))
)
VIDEO_CACHE_DIR = os.path.abspath(
    os.getenv("IBVAP_VIDEO_CACHE_DIR", os.path.join(ROOT_WORKSPACE, ".cache", "video_analysis"))
)
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(VIDEO_CACHE_DIR, exist_ok=True)

ALLOWED_VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v"}
MIME_BY_EXT = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
}
EXT_BY_MIME = {
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-m4v": ".m4v",
}
MEDIA_ID_PATTERN = re.compile(r"^([a-f0-9]{16})\.(mp4|webm|mov|m4v)$")
CLIP_HASH_PATTERN = re.compile(r"^[a-f0-9]{16}$")

DEFAULT_PIPELINE_VERSION = "v1-yolo-anpr"
CACHE_SCHEMA_VERSION = 2
MAX_UPLOAD_BYTES = int(os.getenv("IBVAP_MAX_UPLOAD_BYTES", str(512 * 1024 * 1024)))

_VEHICLE_CLASS_SET = {
    "car",
    "van",
    "suv",
    "vehicle",
    "auto-rickshaw",
    "auto_rickshaw",
    "three-wheeler",
    "three_wheeler",
    "motorcycle",
    "bicycle",
    "two-wheeler",
    "two_wheeler",
    "truck",
    "bus",
    "truck/bus",
    "truck_bus",
}
_PEDESTRIAN_CLASS_SET = {"person", "pedestrian", "rider"}


def compute_video_content_hash(
    raw_bytes: Optional[bytes] = None,
    file_path: Optional[str] = None,
) -> str:
    """
    Canonical SHA-256 content hash (first 16 hex chars) computed identically
    whether given raw uploaded bytes or a local file path.
    """
    hasher = hashlib.sha256()
    if raw_bytes is not None:
        hasher.update(raw_bytes)
        return hasher.hexdigest()[:16]
    if file_path is not None:
        with open(file_path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                hasher.update(chunk)
        return hasher.hexdigest()[:16]
    raise ValueError("Either raw_bytes or file_path must be supplied")


def infer_video_extension(filename: Optional[str], content_type: Optional[str] = None) -> Optional[str]:
    if filename:
        _, ext = os.path.splitext(os.path.basename(filename).strip())
        ext_lower = ext.lower()
        if ext_lower in ALLOWED_VIDEO_EXTS:
            return ext_lower
        if ext_lower and ext_lower not in ALLOWED_VIDEO_EXTS:
            return None
    if content_type:
        ct = content_type.split(";")[0].strip().lower()
        if ct in EXT_BY_MIME:
            return EXT_BY_MIME[ct]
    return ".mp4" if not filename else None


def probe_video_metadata(video_file_path: str) -> Dict[str, Any]:
    cap = cv2.VideoCapture(video_file_path)
    try:
        if not cap.isOpened():
            raise ValueError("Uploaded file could not be decoded as video.")
        raw_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        fps = raw_fps if (math.isfinite(raw_fps) and 1.0 <= raw_fps <= 240.0) else 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        if total_frames <= 0 or width <= 0 or height <= 0:
            ret, frame = cap.read()
            if not ret or frame is None:
                raise ValueError("Uploaded video contains no decodable frames.")
            height, width = frame.shape[:2]
            total_frames = max(1, total_frames)
        duration = round(total_frames / fps, 2) if fps > 0 else 0.0
        return {
            "fps": round(fps, 3),
            "totalFrames": total_frames,
            "width": width,
            "height": height,
            "duration": duration,
        }
    finally:
        cap.release()
        if "detector" in locals() and getattr(detector, "async_anpr", None) is not None:
            try:
                detector.async_anpr.shutdown()
            except Exception:
                pass


def extract_media_frame_at_time(
    video_file_path: str,
    target_sec: float,
    max_dim: int = 1280,
) -> Dict[str, Any]:
    """
    Non-disruptively seeks an independent VideoCapture reader to `target_sec`,
    validates against clip duration, and returns a JPEG base64 data URL.
    """
    if not math.isfinite(target_sec):
        raise ValueError("Requested timestamp must be a finite number of seconds.")

    cap = cv2.VideoCapture(video_file_path)
    try:
        if not cap.isOpened():
            raise ValueError("Media file could not be opened for frame extraction.")
        raw_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        fps = raw_fps if (math.isfinite(raw_fps) and 1.0 <= raw_fps <= 240.0) else 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if total_frames <= 0:
            raise ValueError("Media contains no decodable frame count.")
        duration_sec = round(total_frames / fps, 3)

        if target_sec < 0.0 or target_sec > (duration_sec + 0.5):
            raise ValueError(
                f"Requested timestamp {target_sec:.2f}s is outside clip duration (0.00s - {duration_sec:.2f}s)."
            )

        clamped_sec = min(max(0.0, target_sec), max(0.0, duration_sec - (0.5 / fps)))
        target_idx = min(max(0, total_frames - 1), max(0, int(round(clamped_sec * fps))))

        frame = None
        actual_idx = target_idx
        for back_offset in (0, 1, 2, 4):
            seek_idx = max(0, target_idx - back_offset)
            cap.set(cv2.CAP_PROP_POS_FRAMES, seek_idx)
            ret, candidate = cap.read()
            if ret and candidate is not None:
                frame = candidate
                actual_idx = seek_idx
                break

        if frame is None:
            raise ValueError(f"Could not decode video frame at t={target_sec:.2f}s.")

        h, w = frame.shape[:2]
        long_side = max(h, w)
        if long_side > max_dim and long_side > 0:
            scale = max_dim / float(long_side)
            new_w = max(1, int(round(w * scale)))
            new_h = max(1, int(round(h * scale)))
            frame = cv2.resize(frame, (new_w, new_h), interpolation=cv2.INTER_AREA)
            h, w = frame.shape[:2]

        ok, enc = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        if not ok:
            raise ValueError("Failed to encode extracted video frame to JPEG.")

        import base64 as _b64

        b64_str = _b64.b64encode(enc.tobytes()).decode("ascii")
        actual_time = round(actual_idx / fps, 2)
        return {
            "requestedTimeSec": round(target_sec, 2),
            "actualTimeSec": actual_time,
            "durationSec": round(duration_sec, 2),
            "width": w,
            "height": h,
            "frameBase64": f"data:image/jpeg;base64,{b64_str}",
        }
    finally:
        cap.release()
        if "detector" in locals() and getattr(detector, "async_anpr", None) is not None:
            try:
                detector.async_anpr.shutdown()
            except Exception:
                pass


def validate_media_id(media_id: str) -> Optional[Tuple[str, str, str]]:
    """
    Validates media_id strictly against `<16hex>.<ext>` and ensures the resolved path
    remains inside UPLOAD_DIR. Returns `(file_path, media_type, clip_hash)` or None.
    """
    if not media_id or "/" in media_id or "\\" in media_id or ".." in media_id:
        return None
    match = MEDIA_ID_PATTERN.match(media_id)
    if not match:
        return None
    clip_hash = match.group(1)
    ext = f".{match.group(2)}"
    upload_real = os.path.realpath(UPLOAD_DIR)
    candidate_real = os.path.realpath(os.path.join(UPLOAD_DIR, media_id))
    if os.path.commonpath([upload_real, candidate_real]) != upload_real:
        return None
    return candidate_real, MIME_BY_EXT.get(ext, "video/mp4"), clip_hash


def resolve_stored_media_by_hash(clip_hash: str) -> Optional[str]:
    if not clip_hash or not CLIP_HASH_PATTERN.match(clip_hash):
        return None
    for ext in ALLOWED_VIDEO_EXTS:
        candidate = os.path.join(UPLOAD_DIR, f"{clip_hash}{ext}")
        if os.path.isfile(candidate):
            return candidate
    return None


def resolve_video_path_arg(video_path: Optional[str]) -> Optional[str]:
    if not video_path:
        return None
    clean_p = video_path.strip().replace("\\", "/")

    # Handle durable media URL references (`/api/vision/media/<id>` or `/media/<id>`)
    for prefix in ("/api/vision/media/", "/media/"):
        if clean_p.startswith(prefix):
            media_id = clean_p[len(prefix) :].split("?")[0]
            validated = validate_media_id(media_id)
            if validated and os.path.isfile(validated[0]):
                return validated[0]
            return None

    if os.path.isabs(clean_p) and os.path.isfile(clean_p):
        resolved_real = os.path.realpath(clean_p)
        allowed_roots = [
            os.path.realpath(ROOT_WORKSPACE),
            os.path.realpath(UPLOAD_DIR),
            os.path.realpath(VIDEO_CACHE_DIR),
            os.path.realpath(tempfile.gettempdir()),
        ]
        if any(resolved_real == r or resolved_real.startswith(r + os.sep) for r in allowed_roots):
            return clean_p
        return None

    candidates = [
        os.path.join(ROOT_WORKSPACE, clean_p),
        os.path.join(ROOT_WORKSPACE, clean_p.lstrip("/")),
        os.path.join(ROOT_WORKSPACE, "samples", os.path.basename(clean_p)),
        os.path.join(UPLOAD_DIR, os.path.basename(clean_p)),
        os.path.join(os.getcwd(), clean_p),
        os.path.join(os.getcwd(), clean_p.lstrip("/")),
        os.path.join(os.getcwd(), "samples", os.path.basename(clean_p)),
        clean_p,
    ]
    for candidate in candidates:
        if os.path.isfile(candidate):
            return candidate
    return None


def parse_byte_range(range_header: str, file_size: int) -> Optional[Tuple[int, int]]:
    """Parses single HTTP `Range: bytes=start-end` header; returns inclusive `(start, end)` or None if unsatisfiable."""
    if not range_header or not range_header.lower().startswith("bytes=") or file_size <= 0:
        return None
    spec = range_header[6:].strip()
    if "," in spec or "-" not in spec:
        return None
    start_str, end_str = spec.split("-", 1)
    try:
        if start_str == "":
            suffix_len = int(end_str)
            if suffix_len <= 0:
                return None
            start = max(0, file_size - suffix_len)
            end = file_size - 1
            return start, end
        start = int(start_str)
        end = file_size - 1 if end_str == "" else min(int(end_str), file_size - 1)
        if start < 0 or start > end or start >= file_size:
            return None
        return start, end
    except ValueError:
        return None


def _normalize_anpr_dict(anpr_dict: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Re-evaluates an ANPR payload through authoritative format & recognition-state rules."""
    if not isinstance(anpr_dict, dict):
        return None

    out = dict(anpr_dict)
    is_distance_gated = bool(out.get("isDistanceGated") or out.get("formatType") == "distance_gated")
    raw_source = str(out.get("rawOcrText") or out.get("plateText") or out.get("plateNumber") or "").strip()
    raw_clean = PlateValidator.clean_text(raw_source)

    if is_distance_gated:
        out["rawOcrText"] = raw_clean or None
        out["plateText"] = ""
        out["plateNumber"] = ""
        out["isReadable"] = False
        out["isValidFormat"] = False
        out["isIncompleteCandidate"] = False
        out["formatType"] = "distance_gated"
        out["recognitionState"] = "UNREADABLE"
        out["validationStatus"] = "Plate not legible at this distance"
        return out

    if not raw_clean:
        out["rawOcrText"] = None
        out["plateText"] = ""
        out["plateNumber"] = ""
        out["isReadable"] = False
        out["isValidFormat"] = False
        out["isIncompleteCandidate"] = False
        out["formatType"] = "invalid"
        out["recognitionState"] = "UNREADABLE"
        out["validationStatus"] = "Plate unreadable"
        return out

    conf = float(out.get("confidence") or 0.0)
    char_confs = out.get("charConfidences")
    valid_info = PlateValidator.validate_indian_registration(raw_clean)
    prior_state = str(out.get("recognitionState") or "").upper()
    vote_count = max(2, int(out.get("attempts") or 2)) if prior_state == "CONFIRMED" else 1

    rec_state, vstatus = determine_recognition_state(
        plate_text=raw_clean,
        confidence=conf,
        is_valid_format=bool(valid_info.get("is_valid")),
        char_confs=char_confs if isinstance(char_confs, list) else None,
        vote_count=vote_count,
        is_distance_gated=False,
    )
    is_readable = rec_state != "UNREADABLE"
    is_valid = rec_state in ("CONFIRMED", "TENTATIVE")
    is_incomplete = is_incomplete_plate_fragment(raw_clean, valid_info) if is_readable else False
    display_plate = raw_clean if is_readable else ""

    out["rawOcrText"] = raw_clean
    out["plateText"] = display_plate
    out["plateNumber"] = display_plate
    out["isReadable"] = is_readable
    out["isValidFormat"] = is_valid
    out["isIncompleteCandidate"] = is_incomplete
    out["formatType"] = valid_info.get("format_type", "invalid") if is_valid else "invalid"
    out["recognitionState"] = rec_state
    out["validationStatus"] = vstatus
    out["isSyntacticMatch"] = bool(valid_info.get("is_syntactic_match", False))
    out["standardNormalizedPlate"] = valid_info.get("standard_normalized_plate")
    out["stateCode"] = valid_info.get("state_code")
    out["rtoCode"] = valid_info.get("rto_code")
    out["series"] = valid_info.get("series")
    out["stateName"] = valid_info.get("state_name")
    out["rtoOffice"] = valid_info.get("rto_office")
    return out


def _bbox_iou_and_jump(prev_bbox: Dict[str, Any], curr_bbox: Dict[str, Any], dt_sec: float) -> Tuple[float, float, float]:
    """Returns (iou, area_ratio, center_distance) between two normalized boxes."""
    px = float(prev_bbox.get("x") or 0.0)
    py = float(prev_bbox.get("y") or 0.0)
    pw = max(0.0, float(prev_bbox.get("width") or 0.0))
    ph = max(0.0, float(prev_bbox.get("height") or 0.0))
    cx = float(curr_bbox.get("x") or 0.0)
    cy = float(curr_bbox.get("y") or 0.0)
    cw = max(0.0, float(curr_bbox.get("width") or 0.0))
    ch = max(0.0, float(curr_bbox.get("height") or 0.0))

    ix1, iy1 = max(px, cx), max(py, cy)
    ix2, iy2 = min(px + pw, cx + cw), min(py + ph, cy + ch)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    area_p = pw * ph
    area_c = cw * ch
    union = area_p + area_c - inter
    iou = (inter / union) if union > 1e-6 else 0.0
    area_ratio = (max(area_p, area_c) / max(1e-6, min(area_p, area_c))) if (area_p > 0 and area_c > 0) else 1.0
    dist = math.hypot((cx + cw / 2.0) - (px + pw / 2.0), (cy + ch / 2.0) - (py + ph / 2.0))
    return iou, area_ratio, dist


def sanitize_cached_analysis_frames(cached_frames: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Re-normalizes frame ANPR objects using authoritative format/state rules, clears
    cross-vehicle plate leakage on track ID reuse/jumps, preserves monotonic CONFIRMED
    reads within contiguous track segments, and removes placeholder frame banners.
    """
    import copy

    sanitized_frames: List[Dict[str, Any]] = []
    track_state: Dict[Any, Dict[str, Any]] = {}

    for frame in cached_frames or []:
        f_copy = dict(frame)
        t_sec = float(f_copy.get("timestamp") or 0.0)
        new_objects: List[Dict[str, Any]] = []
        frame_plate_result = None

        for obj in f_copy.get("objects") or []:
            o_copy = dict(obj)
            tid = o_copy.get("id")
            bbox = o_copy.get("bbox") or {}
            anpr_norm = _normalize_anpr_dict(o_copy.get("anpr"))

            state = track_state.get(tid) if tid is not None else None
            if state is not None:
                dt_sec = t_sec - state["last_seen_ts"]
                iou, area_ratio, dist = _bbox_iou_and_jump(state["last_bbox"], bbox, dt_sec)
                prior_confirmed = state.get("best_confirmed")
                prior_plate = (prior_confirmed.get("plateText") or "") if prior_confirmed else ""
                cand_plate_raw = (anpr_norm.get("rawOcrText") or anpr_norm.get("plateText") or "") if anpr_norm else ""
                # Only treat >2.5s gap as same continuous receding vehicle if a distinct degraded prefix substring matches
                is_degraded_continuation = bool(
                    prior_plate
                    and cand_plate_raw
                    and cand_plate_raw != prior_plate
                    and len(cand_plate_raw) >= 6
                    and len(cand_plate_raw) < len(prior_plate)
                    and cand_plate_raw[:4] == prior_plate[:4]
                )
                jumped = (
                    (dt_sec > 2.5 and not is_degraded_continuation)
                    or (area_ratio > 2.4 and iou < 0.15 and not is_degraded_continuation)
                    or (dist > 0.25 and iou == 0.0 and dt_sec <= 0.6)
                )
                if jumped:
                    # Track ID was reused or drifted onto a different vehicle; do not carry old plates forward
                    if prior_confirmed:
                        state["blocked_inherited"].add(prior_plate)
                    for prev_seen in state.get("seen_plates", ()):
                        if prev_seen:
                            state["blocked_inherited"].add(prev_seen)
                    state["best_confirmed"] = None

            if state is None and tid is not None:
                state = {
                    "last_seen_ts": t_sec,
                    "last_bbox": dict(bbox),
                    "best_confirmed": None,
                    "blocked_inherited": set(),
                    "seen_plates": set(),
                }
                track_state[tid] = state
            elif state is not None:
                state["last_seen_ts"] = t_sec
                state["last_bbox"] = dict(bbox)

            if state is not None and anpr_norm is not None:
                cand_plate = anpr_norm.get("plateText") or ""
                if cand_plate and cand_plate in state["blocked_inherited"]:
                    # Strip stale plate leaked onto a reused track ID after disappearance/jump
                    anpr_norm = None
                elif cand_plate:
                    state["seen_plates"].add(cand_plate)

            if state is not None:
                best_conf = state.get("best_confirmed")
                if anpr_norm is not None and anpr_norm.get("recognitionState") == "CONFIRMED":
                    curr_best_conf = best_conf.get("confidence", 0.0) if best_conf else -1.0
                    if best_conf is None or float(anpr_norm.get("confidence") or 0.0) >= curr_best_conf:
                        state["best_confirmed"] = copy.deepcopy(anpr_norm)
                        # Once freshly confirmed cleanly on this segment, remove from any prior blocklist
                        state["blocked_inherited"].discard(anpr_norm.get("plateText"))
                elif best_conf is not None:
                    # Monotonic preservation: do not downgrade a confirmed plate to a clipped/unreadable read
                    if (
                        anpr_norm is None
                        or not anpr_norm.get("isReadable")
                        or anpr_norm.get("recognitionState") != "CONFIRMED"
                    ):
                        anpr_norm = copy.deepcopy(best_conf)

            o_copy["anpr"] = anpr_norm
            new_objects.append(o_copy)

            if (
                frame_plate_result is None
                and anpr_norm is not None
                and anpr_norm.get("isReadable")
                and anpr_norm.get("plateText")
                and anpr_norm.get("recognitionState") in ("CONFIRMED", "TENTATIVE")
            ):
                frame_plate_result = {
                    "plate": anpr_norm.get("plateText"),
                    "confidence": anpr_norm.get("confidence"),
                    "cropUrl": anpr_norm.get("plateCropDataUrl") or anpr_norm.get("cropDataUrl"),
                    "isValidFormat": anpr_norm.get("isValidFormat"),
                    "formatType": anpr_norm.get("formatType"),
                    "validationStatus": anpr_norm.get("validationStatus"),
                    "recognitionState": anpr_norm.get("recognitionState"),
                }

        f_copy["objects"] = new_objects
        f_copy["plateResult"] = frame_plate_result
        sanitized_frames.append(f_copy)

    return sanitized_frames


def _build_discovered_plates(cached_frames: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    seen_plates: Dict[str, Dict[str, Any]] = {}
    for f in cached_frames:
        t_sec = f["timestamp"]
        for obj in f.get("objects", []):
            anpr = obj.get("anpr")
            if not (anpr and anpr.get("isReadable") and anpr.get("plateText")):
                continue
            plate_txt = str(anpr["plateText"]).strip().upper()
            clean_txt = PlateValidator.clean_text(plate_txt)
            conf = float(anpr.get("confidence", 0.0))
            rec_state = str(anpr.get("recognitionState") or "")
            is_valid = bool(anpr.get("isValidFormat", False))
            is_incomplete = bool(anpr.get("isIncompleteCandidate", False))
            tid = obj.get("id")

            if is_non_plate_placeholder(clean_txt) or len(clean_txt) < 6:
                continue
            if rec_state == "UNREADABLE":
                continue
            # Exclude prefix fragments lacking trailing digits completely (e.g., KA01MV) from discovered plate list
            has_trailing_digits = bool(re.search(r"\d+$", clean_txt))
            if is_incomplete and not has_trailing_digits:
                continue
            if not is_valid and conf < 70.0:
                continue

            status = "Valid format" if (is_valid and not is_incomplete and conf >= 80.0) else "Candidate needs review"
            matching_key = None
            for ex_key, ex_rec in seen_plates.items():
                ex_plate = ex_rec.get("plateNumber", "")
                same_track_close_time = bool(tid and ex_rec.get("trackId") == tid and abs(float(ex_rec.get("videoTime") or 0.0) - float(t_sec)) <= 4.0)
                if same_track_close_time and (clean_txt.startswith(ex_plate[:6]) or ex_plate.startswith(clean_txt[:6])):
                    matching_key = ex_key
                    break
                if ex_plate == clean_txt:
                    matching_key = ex_key
                    break
                if same_track_close_time and abs(len(ex_plate) - len(clean_txt)) <= 2:
                    diff = sum(1 for c1, c2 in zip(ex_plate, clean_txt) if c1 != c2) + abs(len(ex_plate) - len(clean_txt))
                    if diff <= 2:
                        matching_key = ex_key
                        break

            if matching_key is not None:
                existing = seen_plates[matching_key]
                existing_complete_valid = bool(existing.get("isValidFormat")) and not bool(existing.get("isIncompleteCandidate"))
                new_complete_valid = bool(is_valid and not is_incomplete and conf >= 80.0)
                existing_tier = (existing_complete_valid, float(existing.get("confidence") or 0.0), len(existing.get("plateNumber") or ""))
                new_tier = (new_complete_valid, conf, len(clean_txt))
                should_promote = new_tier > existing_tier

                alt_reads = set(existing.get("alternativeReads") or [])
                if existing.get("plateNumber") and existing.get("plateNumber") != clean_txt:
                    alt_reads.add(existing.get("plateNumber"))
                if clean_txt and clean_txt != existing.get("plateNumber"):
                    alt_reads.add(clean_txt)

                winning_plate = clean_txt if should_promote else existing.get("plateNumber")
                alt_reads.discard(winning_plate)
                existing["plate"] = winning_plate
                existing["plateNumber"] = winning_plate
                existing["alternativeReads"] = list(alt_reads)
                existing["confidence"] = max(float(existing.get("confidence") or 0.0), conf)
                if should_promote:
                    existing["rawOcrText"] = anpr.get("rawOcrText") or clean_txt
                    existing["status"] = status
                    existing["recognitionState"] = rec_state or ("CONFIRMED" if new_complete_valid else "NEEDS_REVIEW")
                    existing["isValidFormat"] = new_complete_valid
                    existing["isIncompleteCandidate"] = is_incomplete
                    existing["validationStatus"] = status
                    existing["formatType"] = anpr.get("formatType", "standard" if new_complete_valid else "invalid")
                    existing["cropUrl"] = anpr.get("plateCropDataUrl") or anpr.get("cropDataUrl") or existing.get("cropUrl")
                    existing["vehicleThumbnailUrl"] = anpr.get("vehicleCropDataUrl") or existing.get("vehicleThumbnailUrl")
                    existing["stateCode"] = anpr.get("stateCode")
                    existing["stateName"] = anpr.get("stateName")
                    existing["rtoCode"] = anpr.get("rtoCode")
                    existing["rtoOffice"] = anpr.get("rtoOffice")
            else:
                new_key = f"{tid}:{clean_txt[:4]}" if tid else clean_txt
                seen_plates[new_key] = {
                    "id": f"rec-{clean_txt}-{tid or int(t_sec * 1000)}",
                    "trackId": tid,
                    "plate": clean_txt,
                    "plateNumber": clean_txt,
                    "rawOcrText": anpr.get("rawOcrText") or clean_txt,
                    "alternativeReads": [],
                    "confidence": conf,
                    "status": status,
                    "recognitionState": rec_state or ("CONFIRMED" if is_valid else "NEEDS_REVIEW"),
                    "isValidFormat": is_valid and not is_incomplete and conf >= 80.0,
                    "isIncompleteCandidate": is_incomplete,
                    "formatType": anpr.get("formatType", "standard" if is_valid else "invalid"),
                    "validationStatus": status,
                    "cropUrl": anpr.get("plateCropDataUrl") or anpr.get("cropDataUrl"),
                    "vehicleThumbnailUrl": anpr.get("vehicleCropDataUrl") or anpr.get("cropDataUrl"),
                    "stateCode": anpr.get("stateCode"),
                    "stateName": anpr.get("stateName"),
                    "rtoCode": anpr.get("rtoCode"),
                    "rtoOffice": anpr.get("rtoOffice"),
                    "objectClass": obj.get("class", "car"),
                    "videoTime": t_sec,
                }
    return list(seen_plates.values())


def run_video_analysis_sync(
    target_video_file: str,
    v_hash: str,
    step_sec: float = 0.20,
    progress_cb: Optional[Callable[[int, int], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict[str, Any]:
    """
    Runs synchronous OpenCV + YOLO + ANPR analysis (must be invoked from a worker thread,
    never directly on the asyncio event loop). Checks canonical cache `<v_hash>.json` first.
    """
    cache_file = os.path.join(VIDEO_CACHE_DIR, f"{v_hash}.json")
    if os.path.isfile(cache_file):
        try:
            with open(cache_file, "r", encoding="utf-8") as f:
                cached_res = json.load(f)
            if cached_res.get("videoId") == v_hash and isinstance(cached_res.get("frames"), list) and len(cached_res["frames"]) > 0:
                if int(cached_res.get("cacheSchemaVersion") or 1) < CACHE_SCHEMA_VERSION:
                    sanitized_frames = sanitize_cached_analysis_frames(cached_res["frames"])
                    cached_res["frames"] = sanitized_frames
                    cached_res["discoveredPlates"] = _build_discovered_plates(sanitized_frames)
                    cached_res["cacheSchemaVersion"] = CACHE_SCHEMA_VERSION
                    tmp_upgrade = f"{cache_file}.tmp.{uuid.uuid4().hex[:8]}"
                    try:
                        with open(tmp_upgrade, "w", encoding="utf-8") as wf:
                            json.dump(cached_res, wf)
                        os.replace(tmp_upgrade, cache_file)
                    except Exception:
                        try:
                            if os.path.exists(tmp_upgrade):
                                os.remove(tmp_upgrade)
                        except OSError:
                            pass
                if progress_cb:
                    n = len(cached_res["frames"])
                    progress_cb(n, n)
                return cached_res
        except Exception:
            pass

    cap = cv2.VideoCapture(target_video_file)
    if not cap.isOpened():
        raise RuntimeError(f"Could not open video file for analysis: {os.path.basename(target_video_file)}")

    try:
        raw_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        fps = raw_fps if (math.isfinite(raw_fps) and 1.0 <= raw_fps <= 240.0) else 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        duration = total_frames / fps if fps > 0 and total_frames > 0 else 5.0
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 1280)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 720)

        detector = SurveillanceDetector()
        engine = FastALPREngine.get_instance()

        cached_frames: List[Dict[str, Any]] = []
        step_frames = max(1, int(round(max(0.05, step_sec) * fps)))
        total_steps = max(1, int(np.ceil(max(1, total_frames) / step_frames)))

        if progress_cb:
            progress_cb(0, total_steps)

        for step_idx in range(total_steps):
            if cancel_check and cancel_check():
                raise RuntimeError("Analysis cancelled")

            f_idx = min(max(0, total_frames - 1), step_idx * step_frames)
            cap.set(cv2.CAP_PROP_POS_FRAMES, f_idx)
            ret, frame = cap.read()
            if not ret or frame is None:
                break

            timestamp_sec = round(f_idx / fps, 2)
            avg_lum = compute_frame_luminance(frame)
            is_night = avg_lum < settings.LOW_LIGHT_LUMINANCE_THRESHOLD

            ents, _ = detector.process_frame(frame, timestamp_sec)

            tracked_objects: List[Dict[str, Any]] = []
            plate_result = None

            for ent in ents:
                anpr_dict = None
                existing_anpr = getattr(ent, "anpr", None)
                needs_anpr = existing_anpr is None or (
                    not getattr(existing_anpr, "isValidFormat", False)
                    or getattr(existing_anpr, "confidence", 0.0) < 85.0
                )

                if needs_anpr and ent.class_name in ["car", "truck", "bus", "truck/bus", "two-wheeler", "motorcycle", "three-wheeler", "auto-rickshaw"]:
                    bx = ent.bbox
                    vx1 = max(0, int((bx.x - bx.width * 0.08) * width))
                    vy1 = max(0, int((bx.y - bx.height * 0.08) * height))
                    vx2 = min(width, int((bx.x + bx.width * 1.08) * width))
                    vy2 = min(height, int((bx.y + bx.height * 1.08) * height))
                    v_crop = frame[vy1:vy2, vx1:vx2]
                    if v_crop.shape[0] >= 20 and v_crop.shape[1] >= 30:
                        t0_ocr = time.perf_counter()
                        res = engine.process_vehicle_crop(v_crop, track_id=ent.id, vehicle_class=ent.class_name)
                        dur_ocr_ms = (time.perf_counter() - t0_ocr) * 1000.0
                        detector.async_anpr.record_ocr_result(res, dur_ocr_ms, vehicle_increment=1)
                        try:
                            import sys
                            main_mod = sys.modules.get("app.main")
                            if main_mod is not None and hasattr(main_mod, "get_shared_detector"):
                                main_mod.get_shared_detector().async_anpr.record_ocr_result(res, dur_ocr_ms, vehicle_increment=1)
                        except Exception:
                            pass
                        if res.isReadable and res.plateText:
                            if (
                                existing_anpr is None
                                or (res.isValidFormat and not getattr(existing_anpr, "isValidFormat", False))
                                or (res.confidence > getattr(existing_anpr, "confidence", 0.0))
                            ):
                                ent.anpr = res
                                anpr_dict = res.dict() if hasattr(res, "dict") else res
                            else:
                                anpr_dict = existing_anpr.dict() if hasattr(existing_anpr, "dict") else existing_anpr
                        else:
                            anpr_dict = existing_anpr.dict() if existing_anpr and hasattr(existing_anpr, "dict") else existing_anpr
                elif existing_anpr is not None:
                    anpr_dict = existing_anpr.dict() if hasattr(existing_anpr, "dict") else existing_anpr

                ent_dict = {
                    "id": ent.id,
                    "class": ent.class_name,
                    "confidence": round(ent.confidence / 100.0 if ent.confidence > 1 else ent.confidence, 2),
                    "bbox": {
                        "x": ent.bbox.x,
                        "y": ent.bbox.y,
                        "width": ent.bbox.width,
                        "height": ent.bbox.height,
                    },
                    "velocity": getattr(ent, "velocity", 0.0),
                    "direction": getattr(ent, "direction", "Stationary"),
                    "speed": getattr(ent, "speed", "0 px/s"),
                    "state": getattr(ent, "state", "confirmed"),
                    "appearance": ent.appearance.dict()
                    if getattr(ent, "appearance", None) and hasattr(ent.appearance, "dict")
                    else getattr(ent, "appearance", None),
                    "anpr": anpr_dict,
                }
                tracked_objects.append(ent_dict)

                if anpr_dict and anpr_dict.get("isReadable") and anpr_dict.get("plateText"):
                    plate_result = {
                        "plate": anpr_dict.get("plateText"),
                        "confidence": anpr_dict.get("confidence"),
                        "cropUrl": anpr_dict.get("plateCropDataUrl") or anpr_dict.get("cropDataUrl"),
                        "isValidFormat": anpr_dict.get("isValidFormat"),
                        "formatType": anpr_dict.get("formatType"),
                        "validationStatus": anpr_dict.get("validationStatus"),
                    }

            cached_frames.append({
                "timestamp": timestamp_sec,
                "objects": tracked_objects,
                "luminance": round(avg_lum, 1),
                "isNight": is_night,
                "plateResult": plate_result,
            })

            if progress_cb:
                progress_cb(step_idx + 1, total_steps)
    finally:
        cap.release()
        if "detector" in locals() and getattr(detector, "async_anpr", None) is not None:
            try:
                detector.async_anpr.shutdown()
            except Exception:
                pass

    cached_frames = sanitize_cached_analysis_frames(cached_frames)
    discovered_plates = _build_discovered_plates(cached_frames)
    res_data = {
        "status": "ok",
        "videoId": v_hash,
        "cacheSchemaVersion": CACHE_SCHEMA_VERSION,
        "duration": round(duration, 2),
        "fps": round(fps, 3),
        "totalFrames": len(cached_frames),
        "frames": cached_frames,
        "discoveredPlates": discovered_plates,
        "isComplete": True,
    }

    tmp_cache = f"{cache_file}.tmp.{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_cache, "w", encoding="utf-8") as f:
            json.dump(res_data, f)
        os.replace(tmp_cache, cache_file)
    except Exception as e:
        print(f"[VideoAnalyze] Cache write warning: {e}")
        try:
            if os.path.exists(tmp_cache):
                os.remove(tmp_cache)
        except OSError:
            pass

    return res_data


def summarize_result_for_core(res_data: Dict[str, Any]) -> Dict[str, Any]:
    """Computes authoritative summary matching frontend `computeAuthoritativeSummary`."""
    unique_map: Dict[str, Dict[str, Any]] = {}
    track_kinematics: Dict[str, Dict[str, Any]] = {}

    for f in res_data.get("frames") or []:
        for obj in f.get("objects") or []:
            oid = obj.get("id")
            if oid is None:
                continue
            key = str(oid)
            if key not in unique_map:
                unique_map[key] = obj
            bbox = obj.get("bbox") or {}
            cx = float(bbox.get("x") or 0) + float(bbox.get("width") or 0) / 2.0
            cy = float(bbox.get("y") or 0) + float(bbox.get("height") or 0) / 2.0
            cls_lower = str(obj.get("class") or "").lower().strip()
            spd = obj.get("speed")
            is_moving_flag = bool(obj.get("isMoving")) or (isinstance(spd, (int, float)) and spd > 1.5)
            existing = track_kinematics.get(key)
            if not existing:
                track_kinematics[key] = {
                    "firstX": cx,
                    "firstY": cy,
                    "maxDisp": 0.0,
                    "movingFlag": is_moving_flag,
                    "isVehicle": cls_lower in _VEHICLE_CLASS_SET,
                }
            else:
                disp = math.hypot(cx - existing["firstX"], cy - existing["firstY"])
                if disp > existing["maxDisp"]:
                    existing["maxDisp"] = disp
                if is_moving_flag:
                    existing["movingFlag"] = True

    cars = two_wheelers = auto_rickshaws = trucks_buses = pedestrians = 0
    for ent in unique_map.values():
        cls = str(ent.get("class") or "").lower().strip()
        if cls in _PEDESTRIAN_CLASS_SET:
            pedestrians += 1
        elif cls in {"car", "van", "suv", "vehicle"}:
            cars += 1
        elif cls in {"auto-rickshaw", "auto_rickshaw", "three-wheeler", "three_wheeler"}:
            auto_rickshaws += 1
        elif cls in {"motorcycle", "bicycle", "two-wheeler", "two_wheeler"}:
            two_wheelers += 1
        elif cls in {"truck", "bus", "truck/bus", "truck_bus"}:
            trucks_buses += 1

    total_vehicles = cars + auto_rickshaws + two_wheelers + trucks_buses
    moving_count = 0
    stationary_count = 0
    for k in track_kinematics.values():
        if not k["isVehicle"]:
            continue
        if k["movingFlag"] or k["maxDisp"] > 0.015:
            moving_count += 1
        else:
            stationary_count += 1

    plates_out = []
    for dp in res_data.get("discoveredPlates") or []:
        clean = PlateValidator.clean_text(str(dp.get("plateNumber") or dp.get("plate") or ""))
        if not clean or is_non_plate_placeholder(clean) or len(clean) < 6:
            continue
        conf = float(dp.get("confidence") or 0)
        valid_info = PlateValidator.validate_indian_registration(clean)
        rec_state, vstatus = determine_recognition_state(
            plate_text=clean,
            confidence=conf,
            is_valid_format=bool(valid_info.get("is_valid")),
            char_confs=None,
            vote_count=2 if dp.get("isValidFormat") or dp.get("recognitionState") == "CONFIRMED" else 1,
            is_distance_gated=False,
        )
        if rec_state == "UNREADABLE":
            continue
        is_incomplete = is_incomplete_plate_fragment(clean, valid_info)
        if is_incomplete and not re.search(r"\d+$", clean):
            continue
        is_valid = rec_state in ("CONFIRMED", "TENTATIVE") and not is_incomplete
        plates_out.append({
            "plate": clean,
            "confidence": conf,
            "trackId": dp.get("trackId"),
            "videoTime": dp.get("videoTime"),
            "recognitionState": rec_state,
            "validationStatus": "Valid format" if is_valid else "Candidate needs review",
            "formatType": valid_info.get("format_type", "standard") if is_valid else "invalid",
            "isValidFormat": is_valid,
            "isIncompleteCandidate": is_incomplete,
            "objectClass": dp.get("objectClass") or "car",
        })

    return {
        "totalVehicles": total_vehicles,
        "totalPedestrians": pedestrians,
        "movingCount": moving_count,
        "stationaryCount": stationary_count,
        "classBreakdown": {
            "car": cars,
            "two_wheeler": two_wheelers,
            "auto_rickshaw": auto_rickshaws,
            "truck_bus": trucks_buses,
            "pedestrian": pedestrians,
            "totalTracks": pedestrians + total_vehicles,
        },
        "plateObservations": plates_out,
        "timingMetrics": {
            "durationSec": round(float(res_data.get("duration") or 0), 2),
            "totalFrames": len(res_data.get("frames") or []),
            "fps": res_data.get("fps") or 30,
        },
    }


@dataclass
class VideoJob:
    job_id: str
    analysis_id: str
    camera_id: str
    camera_name: str
    clip_hash: str
    clip_name: str
    pipeline_version: str
    target_file: str
    step_sec: float = 0.20
    status: str = "queued"  # queued | running | completed | failed
    progress_pct: int = 0
    processed_steps: int = 0
    total_steps: int = 0
    error: Optional[str] = None
    cached: bool = False
    cancelled: bool = False
    result: Optional[Dict[str, Any]] = None
    created_at: float = field(default_factory=time.time)
    completed_at: Optional[float] = None


class BackgroundVideoJobManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ibvap-video-job")
        self._jobs: Dict[str, VideoJob] = {}
        self._active_by_key: Dict[Tuple[str, str, str], str] = {}
        self._job_by_analysis_id: Dict[str, str] = {}

    def _post_core_analysis_status(self, job: VideoJob, core_status: str, summary: Optional[Dict[str, Any]] = None) -> Optional[str]:
        if not job.camera_id or job.camera_id.startswith("__"):
            return job.analysis_id
        payload: Dict[str, Any] = {
            "analysisId": job.analysis_id,
            "cameraId": job.camera_id,
            "cameraName": job.camera_name or job.camera_id,
            "clipHash": job.clip_hash,
            "clipName": job.clip_name or job.clip_hash,
            "pipelineVersion": job.pipeline_version,
            "status": core_status,
            "totalVehicles": (summary or {}).get("totalVehicles", 0),
            "totalPedestrians": (summary or {}).get("totalPedestrians", 0),
            "movingCount": (summary or {}).get("movingCount", 0),
            "stationaryCount": (summary or {}).get("stationaryCount", 0),
            "classBreakdown": (summary or {}).get("classBreakdown", {}),
            "plateObservations": (summary or {}).get("plateObservations", []),
            "eventSummary": {},
            "zoneSummary": {},
            "timingMetrics": {
                **((summary or {}).get("timingMetrics") or {}),
                "progressPct": job.progress_pct,
                "processedSteps": job.processed_steps,
                "totalSteps": job.total_steps,
                **({"error": job.error} if job.error else {}),
            },
        }
        try:
            url = f"{settings.CORE_SERVICE_URL.rstrip('/')}/api/analyses"
            with httpx.Client(timeout=httpx.Timeout(1.0, connect=0.3)) as client:
                r = client.post(url, json=payload)
                if r.status_code in (200, 201):
                    saved = r.json()
                    saved_id = saved.get("analysisId")
                    if saved_id:
                        return str(saved_id)
        except Exception:
            pass
        return job.analysis_id

    def _lookup_existing_core_analysis(self, camera_id: str, clip_hash: str, pipeline_version: str) -> Optional[Dict[str, Any]]:
        if not camera_id or camera_id.startswith("__"):
            return None
        try:
            url = f"{settings.CORE_SERVICE_URL.rstrip('/')}/api/analyses"
            with httpx.Client(timeout=httpx.Timeout(0.8, connect=0.25)) as client:
                r = client.get(url, params={"cameraId": camera_id, "clipHash": clip_hash})
                if r.status_code == 200:
                    runs = r.json()
                    if isinstance(runs, list):
                        for run in runs:
                            if run.get("pipelineVersion", DEFAULT_PIPELINE_VERSION) == pipeline_version:
                                return run
        except Exception:
            pass
        return None

    def start_job(
        self,
        *,
        camera_id: Optional[str],
        camera_name: Optional[str],
        clip_hash: str,
        clip_name: Optional[str],
        pipeline_version: Optional[str],
        target_file: str,
        requested_analysis_id: Optional[str] = None,
        step_sec: float = 0.20,
    ) -> VideoJob:
        cam_id = (camera_id or f"__clip_{clip_hash}").strip()
        cam_name = (camera_name or clip_name or cam_id).strip()
        pipe_ver = (pipeline_version or DEFAULT_PIPELINE_VERSION).strip()
        key = (cam_id, clip_hash, pipe_ver)

        with self._lock:
            existing_job_id = self._active_by_key.get(key)
            if existing_job_id and existing_job_id in self._jobs:
                existing = self._jobs[existing_job_id]
                if existing.status in ("queued", "running") and not existing.cancelled:
                    return existing
                if existing.status == "completed" and existing.result is not None:
                    return existing

        # Reuse existing Core Service analysis_id for (cameraId, clipHash, pipelineVersion) when present
        core_existing = self._lookup_existing_core_analysis(cam_id, clip_hash, pipe_ver)
        stable_analysis_id = str(
            (core_existing or {}).get("analysisId")
            or requested_analysis_id
            or uuid.uuid4()
        )

        # Fast-path: canonical cache exists on disk
        cache_file = os.path.join(VIDEO_CACHE_DIR, f"{clip_hash}.json")
        cached_res: Optional[Dict[str, Any]] = None
        if os.path.isfile(cache_file):
            try:
                with open(cache_file, "r", encoding="utf-8") as f:
                    parsed = json.load(f)
                if parsed.get("videoId") == clip_hash and isinstance(parsed.get("frames"), list) and len(parsed["frames"]) > 0:
                    cached_res = parsed
            except Exception:
                cached_res = None

        job_id = f"vjob-{uuid.uuid4().hex[:12]}"
        job = VideoJob(
            job_id=job_id,
            analysis_id=stable_analysis_id,
            camera_id=cam_id,
            camera_name=cam_name,
            clip_hash=clip_hash,
            clip_name=clip_name or os.path.basename(target_file),
            pipeline_version=pipe_ver,
            target_file=target_file,
            step_sec=step_sec,
        )

        with self._lock:
            race_existing_id = self._active_by_key.get(key)
            if race_existing_id and race_existing_id in self._jobs:
                race_existing = self._jobs[race_existing_id]
                if (race_existing.status in ("queued", "running") and not race_existing.cancelled) or (
                    race_existing.status == "completed" and race_existing.result is not None
                ):
                    return race_existing
            if cached_res is not None:
                total_frames = len(cached_res.get("frames") or [])
                job.status = "completed"
                job.progress_pct = 100
                job.processed_steps = total_frames
                job.total_steps = total_frames
                job.cached = True
                job.result = cached_res
                job.completed_at = time.time()
            self._jobs[job.job_id] = job
            self._active_by_key[key] = job.job_id
            self._job_by_analysis_id[job.analysis_id] = job.job_id

        if cached_res is not None:
            summary = summarize_result_for_core(cached_res)
            synced_id = self._post_core_analysis_status(job, "COMPLETED", summary)
            if synced_id:
                job.analysis_id = synced_id
                with self._lock:
                    self._job_by_analysis_id[job.analysis_id] = job.job_id
            return job

        synced_id = self._post_core_analysis_status(job, "QUEUED")
        if synced_id and synced_id != job.analysis_id:
            job.analysis_id = synced_id
            with self._lock:
                self._job_by_analysis_id[job.analysis_id] = job.job_id

        with self._lock:
            if getattr(self._executor, "_shutdown", False):
                self._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ibvap-video-job")
        self._executor.submit(self._run_worker, job.job_id)
        return job

    def _run_worker(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job.cancelled:
                return
            job.status = "running"

        self._post_core_analysis_status(job, "RUNNING")

        def on_progress(done: int, total: int):
            with self._lock:
                j = self._jobs.get(job_id)
                if not j:
                    return
                j.processed_steps = done
                j.total_steps = total
                j.progress_pct = min(99, int(round((done / max(1, total)) * 100))) if done < total else 99

        def is_cancelled() -> bool:
            with self._lock:
                j = self._jobs.get(job_id)
                return bool(j and j.cancelled)

        try:
            res = run_video_analysis_sync(
                job.target_file,
                job.clip_hash,
                step_sec=job.step_sec,
                progress_cb=on_progress,
                cancel_check=is_cancelled,
            )
            summary = summarize_result_for_core(res)
            with self._lock:
                job.result = res
                job.status = "completed"
                job.progress_pct = 100
                job.processed_steps = max(job.processed_steps, len(res.get("frames") or []))
                job.total_steps = max(job.total_steps, job.processed_steps)
                job.completed_at = time.time()
            self._post_core_analysis_status(job, "COMPLETED", summary)
        except Exception as exc:
            with self._lock:
                job.status = "failed"
                job.error = str(exc)
                job.completed_at = time.time()
            self._post_core_analysis_status(job, "FAILED")

    def get_job(self, job_or_analysis_id: str) -> Optional[VideoJob]:
        with self._lock:
            if job_or_analysis_id in self._jobs:
                return self._jobs[job_or_analysis_id]
            mapped_id = self._job_by_analysis_id.get(job_or_analysis_id)
            if mapped_id:
                return self._jobs.get(mapped_id)
            return None

    def cancel_by_camera(self, camera_id: str) -> int:
        cancelled_count = 0
        with self._lock:
            for job in self._jobs.values():
                if job.camera_id == camera_id and job.status in ("queued", "running"):
                    job.cancelled = True
                    job.status = "failed"
                    job.error = "Camera removed"
                    cancelled_count += 1
        return cancelled_count

    def serialize_job(self, job: VideoJob, include_result: bool = False) -> Dict[str, Any]:
        with self._lock:
            payload: Dict[str, Any] = {
                "jobId": job.job_id,
                "analysisId": job.analysis_id,
                "cameraId": None if job.camera_id.startswith("__") else job.camera_id,
                "cameraName": job.camera_name,
                "clipHash": job.clip_hash,
                "clipName": job.clip_name,
                "pipelineVersion": job.pipeline_version,
                "status": job.status,
                "progressPct": job.progress_pct,
                "processedSteps": job.processed_steps,
                "totalSteps": job.total_steps,
                "cached": job.cached,
                "error": job.error,
            }
            if include_result and job.result is not None:
                payload["result"] = job.result
            return payload

    def shutdown(self) -> None:
        with self._lock:
            for job in self._jobs.values():
                if job.status in ("queued", "running"):
                    job.cancelled = True
            # Evict oldest finished jobs if unbounded
            if len(self._jobs) > 100:
                finished = [jid for jid, j in self._jobs.items() if j.status in ("completed", "failed")]
                for jid in finished[:-50]:
                    self._jobs.pop(jid, None)
        try:
            self._executor.shutdown(wait=False, cancel_futures=True)
        except TypeError:
            self._executor.shutdown(wait=False)


video_job_manager = BackgroundVideoJobManager()

import os
import shutil
import socket
import uuid
from urllib.parse import urlparse
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import (
    FastAPI,
    HTTPException,
    Header,
    UploadFile,
    File,
    Form,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
    Response,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from app.config import settings
from app.models.schemas import (
    SourceCreateRequest,
    SourceStatusResponse,
    FrameStreamPayload,
    VirtualZone,
)
import base64
import time
import asyncio
import cv2
import numpy as np
from app.services.detector import SurveillanceDetector
from app.services.anpr import FastALPREngine
from app.services.video_source import VideoSourceManager, probe_stream_endpoint, sanitize_stream_url, validate_stream_url_safety
from app.services.core_client import CoreServiceClient

from app.services.video_jobs import (
    DEFAULT_PIPELINE_VERSION,
    MAX_UPLOAD_BYTES,
    ROOT_WORKSPACE,
    UPLOAD_DIR,
    VIDEO_CACHE_DIR,
    compute_video_content_hash,
    extract_media_frame_at_time,
    infer_video_extension,
    parse_byte_range,
    probe_video_metadata,
    resolve_stored_media_by_hash,
    resolve_video_path_arg,
    run_video_analysis_sync,
    validate_media_id,
    video_job_manager,
)

source_manager = VideoSourceManager()
core_client = CoreServiceClient()
shared_detector: Optional[SurveillanceDetector] = None
camera_detectors: dict[str, SurveillanceDetector] = {}
camera_track_stats: dict[str, dict] = {}


def get_shared_detector(camera_id: Optional[str] = None) -> SurveillanceDetector:
    global shared_detector
    if camera_id:
        clean_id = camera_id.strip()
        if clean_id not in camera_detectors:
            camera_detectors[clean_id] = SurveillanceDetector()
        return camera_detectors[clean_id]
    if shared_detector is None:
        shared_detector = SurveillanceDetector()
    return shared_detector


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Security Validation outside dev mode
    env_mode = os.getenv("ENVIRONMENT", os.getenv("NODE_ENV", "development")).lower()
    if env_mode == "production":
        default_tokens = {"ibvap-internal-secret-token-change-in-prod", "default-token", "secret", ""}
        if not settings.SERVICE_TOKEN or settings.SERVICE_TOKEN in default_tokens:
            raise RuntimeError(
                "[FATAL SECURITY ERROR] In production mode, SERVICE_TOKEN must be explicitly configured with a secure secret. Refusing to start."
            )

    # Startup
    source_manager.set_event_loop(asyncio.get_running_loop())
    print(f"[IBVAP AI-Service] Starting on {settings.HOST}:{settings.PORT}")
    yield
    # Shutdown
    print("[IBVAP AI-Service] Shutting down all active video sources & workers...")
    source_manager.shutdown_all()
    if shared_detector is not None and hasattr(shared_detector, "async_anpr"):
        try:
            shared_detector.async_anpr.shutdown()
        except Exception:
            pass
    video_job_manager.shutdown()


app = FastAPI(
    title="IBVAP AI Vision Service",
    description="High-performance vision pipeline: YOLO26, ByteTrack tracking, CLAHE, ANPR & Virtual Zones",
    version="1.0.0",
    lifespan=lifespan,
)

# Restricted CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    det = shared_detector
    wd = det.weapon_detector if det else None
    return {
        "status": "ok",
        "service": "ai-service",
        "device": det.device if det else settings.DEVICE,
        "yolo_model": det.active_model_name if det else settings.YOLO_MODEL,
        "configured_model": settings.YOLO_MODEL,
        "weapon_detection": {
            "enabled": bool(wd.enabled) if wd else False,
            "is_loaded": bool(wd.is_loaded) if wd else False,
            "status": wd.status_label if wd else "UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED",
        },
        "active_sources_count": len(source_manager.sources),
        "sources": source_manager.list_sources(),
    }


@app.post("/settings/quality")
@app.post("/v1/model/quality")
async def update_model_quality(request: Request):
    data = await request.json()
    quality = str(data.get("quality", "fast")).strip().lower()
    if quality not in ("fast", "balanced", "high"):
        raise HTTPException(status_code=400, detail="Invalid quality preset. Expected fast, balanced, or high.")
    det = get_shared_detector()
    await asyncio.to_thread(det.set_quality, quality)
    return {
        "status": "ok",
        "quality": quality,
        "yolo_model": det.active_model_name,
        "imgsz": det.imgsz,
    }


@app.post("/streams/validate")
async def validate_stream(request: Request):
    """
    PRD P0 FR-01/02 RTSP and HTTP stream validation endpoint.
    Executes TCP + OpenCV probe on a worker thread, classifies errors cleanly,
    reads an actual frame to verify decodability, and redacts credentials.
    """
    data = await request.json()
    url = str(data.get("url", "")).strip()
    if not url:
        raise HTTPException(status_code=400, detail="Stream URL is required")

    return await asyncio.to_thread(probe_stream_endpoint, url)


@app.get("/sources")
def list_sources():
    return source_manager.list_sources()


@app.post("/sources", response_model=SourceStatusResponse)
async def create_source(
    request: Request,
    source_id: Optional[str] = Form(None),
    camera_id: Optional[str] = Form(None),
    source_type: str = Form("file"),
    source_url: Optional[str] = Form(None),
    loop: bool = Form(True),
    file: Optional[UploadFile] = File(None),
    x_service_token: Optional[str] = Header(None),
):
    content_type = str(request.headers.get("content-type", "")).lower()
    if "application/json" in content_type:
        body = await request.json()
        source_id = body.get("source_id") or body.get("camera_id") or source_id
        source_type = body.get("source_type") or source_type
        source_url = body.get("source_url") or source_url
        if "loop" in body:
            loop = bool(body["loop"])

    raw_id = (source_id or camera_id or f"cam-{uuid.uuid4().hex[:8]}").strip()
    safe_source_id = "".join(c for c in raw_id if c.isalnum() or c in "-_")[:64] or f"cam-{uuid.uuid4().hex[:8]}"
    temp_file_path: Optional[str] = None

    if file is not None:
        filename = os.path.basename(file.filename or "upload.mp4")
        allowed_extensions = {".mp4", ".avi", ".mov", ".mkv", ".webm"}
        ext = os.path.splitext(filename)[1].lower()
        if ext not in allowed_extensions:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid video format '{ext}'. Allowed: {allowed_extensions}",
            )

        dest_path = os.path.join(UPLOAD_DIR, f"src-{safe_source_id}{ext}")
        total_written = 0
        try:
            with open(dest_path, "wb") as buffer:
                while True:
                    chunk = await file.read(1024 * 1024)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > MAX_UPLOAD_BYTES:
                        raise HTTPException(status_code=413, detail="Uploaded source video exceeds 512 MB limit.")
                    buffer.write(chunk)
        except Exception:
            if os.path.exists(dest_path):
                try:
                    os.remove(dest_path)
                except OSError:
                    pass
            raise
        if total_written == 0:
            raise HTTPException(status_code=400, detail="Uploaded video file is empty.")

        resolved_url = dest_path
        resolved_type = "file"
        temp_file_path = dest_path
    elif source_url:
        resolved_url = source_url.strip()
        resolved_type = "rtsp" if resolved_url.lower().startswith("rtsp://") else (
            "http" if resolved_url.lower().startswith(("http://", "https://")) and source_type == "stream" else source_type
        )
        if resolved_type != "file" and resolved_type != "webcam":
            safe, err_code, err_msg = validate_stream_url_safety(resolved_url)
            if not safe:
                raise HTTPException(status_code=400, detail=f"{err_code}: {err_msg}")
    else:
        raise HTTPException(
            status_code=400,
            detail="Either 'source_url' or a video 'file' upload is required.",
        )

    zone_lookup_id = camera_id.strip() if camera_id else safe_source_id
    zones = await core_client.fetch_camera_zones(zone_lookup_id)

    source = source_manager.add_source(
        source_id=safe_source_id,
        source_type=resolved_type,
        source_url=resolved_url,
        loop=loop,
        zones=zones,
        temp_file_path=temp_file_path,
    )

    return SourceStatusResponse(
        source_id=source.source_id,
        source_type=source.source_type,
        source_url=source.safe_url,
        status=source.status,
        fps=source.fps,
        width=source.width,
        height=source.height,
        total_frames=source.total_frames,
        stream_url=f"/api/vision/stream/{source.source_id}",
        frame_url=f"/api/vision/frame/{source.source_id}",
        ws_url=f"/api/vision/ws/{source.source_id}",
        error_code=source.error_code,
        error_message=source.error_message,
        stats=source.get_stats(),
    )


@app.delete("/sources/{source_id}")
def delete_source(source_id: str):
    removed = source_manager.remove_source(source_id)
    if not removed:
        raise HTTPException(status_code=404, detail=f"Source '{source_id}' not found.")
    return {"message": f"Source '{source_id}' terminated successfully."}


@app.post("/sources/{source_id}/zones")
async def update_source_zones(source_id: str, request: Request):
    source = source_manager.get_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail=f"Source '{source_id}' not found.")
    body = await request.json()
    raw_zones = body.get("zones") if isinstance(body, dict) else body
    if not isinstance(raw_zones, list):
        raise HTTPException(status_code=400, detail="Expected zones array")
    parsed: list[VirtualZone] = [
        VirtualZone(**({**z, "cameraId": z.get("cameraId") or source_id} if isinstance(z, dict) else z))
        for z in raw_zones
    ]
    source.update_zones(parsed)
    return {
        "status": "ok",
        "source_id": source_id,
        "enabled_zones": len(source.zone_monitor.zones),
    }


@app.get("/sources/{source_id}/zones")
def get_source_zones(source_id: str):
    source = source_manager.get_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail=f"Source '{source_id}' not found.")
    return {
        "status": "ok",
        "source_id": source_id,
        "zones": [z.model_dump() if hasattr(z, "model_dump") else z.dict() for z in source.zone_monitor.zones],
    }


@app.get("/zones")
def list_active_source_zones():
    sources = list(source_manager.sources.values())
    return {
        "status": "ok",
        "sources": [
            {
                "source_id": s.source_id,
                "enabled_zones": len(s.zone_monitor.zones),
                "zones": [z.model_dump() if hasattr(z, "model_dump") else z.dict() for z in s.zone_monitor.zones],
            }
            for s in sources
        ],
    }


@app.get("/state/{source_id}", response_model=Optional[FrameStreamPayload])
def get_source_state(source_id: str):
    source = source_manager.get_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail=f"Source '{source_id}' not found.")

    state = source.get_latest_state()
    if not state:
        return FrameStreamPayload(
            frame_index=0,
            timestamp=0,
            width=source.width,
            height=source.height,
            entities=[],
            zone_events=[],
            plates=[],
        )
    return state


@app.get("/frame/{source_id}")
def get_source_frame(source_id: str):
    source = source_manager.get_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail=f"Source '{source_id}' not found.")

    jpeg_bytes = source.get_latest_jpeg()
    if not jpeg_bytes:
        raise HTTPException(status_code=503, detail="No frame available yet from source.")

    return Response(content=jpeg_bytes, media_type="image/jpeg")


@app.get("/stream/{source_id}")
def get_mjpeg_stream(source_id: str):
    source = source_manager.get_source(source_id)
    if not source:
        raise HTTPException(status_code=404, detail=f"Source '{source_id}' not found.")

    def mjpeg_generator():
        last_sent_idx = -1
        while source.running:
            with source.lock:
                cur_idx = source.total_frames
                jpeg = source.latest_frame_jpeg if cur_idx != last_sent_idx else None
            if jpeg:
                last_sent_idx = cur_idx
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    + f"Content-Length: {len(jpeg)}\r\n\r\n".encode("ascii")
                    + jpeg
                    + b"\r\n"
                )
            else:
                time.sleep(0.025)

    return StreamingResponse(
        mjpeg_generator(),
        media_type="multipart/x-mixed-replace; boundary=frame",
    )


@app.websocket("/ws/{source_id}")
async def websocket_source_stream(websocket: WebSocket, source_id: str):
    await websocket.accept()
    source = source_manager.get_source(source_id)
    if not source:
        await websocket.send_json(
            {"error": f"Source '{source_id}' is not active or not found."}
        )
        await websocket.close(code=1008)
        return

    source.subscribers.add(websocket)
    latest_state = source.get_latest_state()
    if latest_state is not None:
        try:
            await websocket.send_text(latest_state.model_dump_json(by_alias=True))
        except Exception:
            pass
    try:
        while source.running or source.status in ("connecting", "active", "disconnected"):
            data = await websocket.receive_text()
            if data == "ping":
                await websocket.send_text("pong")
    except WebSocketDisconnect:
        source.subscribers.discard(websocket)
    except Exception:
        source.subscribers.discard(websocket)


@app.post("/detect")
async def detect_frame(
    request: Request,
    file: Optional[UploadFile] = File(None),
    frameBase64: Optional[str] = Form(None),
    cameraId: Optional[str] = Form(None),
):
    frame_bgr = None
    cam_id = cameraId
    if file is not None:
        contents = await file.read()
        nparr = np.frombuffer(contents, np.uint8)
        frame_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    else:
        content_type = request.headers.get("content-type", "")
        if "application/json" in content_type:
            try:
                body = await request.json()
                cam_id = cam_id or body.get("cameraId") or body.get("camera_id")
                b64 = body.get("frameBase64") or body.get("frame") or body.get("image")
                if b64:
                    clean_b64 = b64.split(",")[-1]
                    decoded = base64.b64decode(clean_b64)
                    nparr = np.frombuffer(decoded, np.uint8)
                    frame_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
            except Exception:
                pass
        if frame_bgr is None and frameBase64:
            clean_b64 = frameBase64.split(",")[-1]
            decoded = base64.b64decode(clean_b64)
            nparr = np.frombuffer(decoded, np.uint8)
            frame_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if frame_bgr is None or frame_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Invalid or empty image frame provided.")

    t0 = time.perf_counter()
    detector = get_shared_detector(cam_id)
    raw_entities, raw_plates = await asyncio.to_thread(detector.process_frame, frame_bgr, time.time())
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    stat_key = (cam_id or "__default__").strip()
    cam_stat = camera_track_stats.setdefault(stat_key, {"unique_ids": set(), "total_detections": 0, "frames": 0})
    cam_stat["frames"] += 1
    cam_stat["total_detections"] += len(raw_entities)

    detections = []
    for ent in raw_entities:
        ent_id = getattr(ent, "id", getattr(ent, "track_id", 1))
        cam_stat["unique_ids"].add(ent_id)
        anpr_val = getattr(ent, "anpr_plate", getattr(ent, "anpr", None))
        detections.append({
            "id": ent_id,
            "class": getattr(ent, "class_name", "object"),
            "confidence": getattr(ent, "confidence", 80) / 100.0 if getattr(ent, "confidence", 80) > 1 else getattr(ent, "confidence", 0.8),
            "bbox": {
                "x": ent.bbox.x,
                "y": ent.bbox.y,
                "width": ent.bbox.width,
                "height": ent.bbox.height,
            },
            "appearance": ent.appearance.model_dump() if hasattr(getattr(ent, "appearance", None), "model_dump") else (ent.appearance.dict() if getattr(ent, "appearance", None) else None),
            "anpr": anpr_val.model_dump() if hasattr(anpr_val, "model_dump") else anpr_val,
            "velocity": getattr(ent, "velocity", 0.0),
            "direction": getattr(ent, "direction", "Stationary"),
            "speed": getattr(ent, "speed", "0 px/s"),
            "state": getattr(ent, "state", "confirmed"),
        })

    weapons_out = []
    for w in getattr(detector, "latest_weapons", []):
        if hasattr(w, "model_dump"):
            weapons_out.append(w.model_dump())
        elif hasattr(w, "dict"):
            weapons_out.append(w.dict())

    return {
        "status": "ok",
        "engine": "ai-service",
        "model": detector.active_model_name,
        "camera_id": cam_id,
        "detections": detections,
        "weapons": weapons_out,
        "count": len(detections),
        "currently_visible": len(detections),
        "unique_tracked": len(cam_stat["unique_ids"]),
        "total_frame_detections": cam_stat["total_detections"],
        "latency_ms": latency_ms,
    }


@app.post("/media/upload")
async def upload_media_endpoint(file: UploadFile = File(...)):
    """
    Stores uploaded video bytes durably in server-side UPLOAD_DIR keyed by canonical
    SHA-256 content hash, validates decodability, and returns a durable media URL.
    """
    import hashlib

    ext = infer_video_extension(file.filename, file.content_type)
    if ext is None:
        raise HTTPException(status_code=400, detail="Unsupported media file extension. Allowed: .mp4, .webm, .mov, .m4v")

    tmp_path = os.path.join(UPLOAD_DIR, f".tmp-{uuid.uuid4().hex}{ext}")
    hasher = hashlib.sha256()
    total_bytes = 0

    try:
        with open(tmp_path, "wb") as out_f:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Uploaded media exceeds maximum allowed size.")
                hasher.update(chunk)
                out_f.write(chunk)

        if total_bytes <= 0:
            raise HTTPException(status_code=400, detail="Uploaded video file is empty.")

        meta = await asyncio.to_thread(probe_video_metadata, tmp_path)
        clip_hash = hasher.hexdigest()[:16]
        media_id = f"{clip_hash}{ext}"
        final_path = os.path.join(UPLOAD_DIR, media_id)

        if not os.path.exists(final_path):
            os.replace(tmp_path, final_path)
        else:
            try:
                os.remove(tmp_path)
            except OSError:
                pass

        return {
            "status": "ok",
            "clipHash": clip_hash,
            "mediaId": media_id,
            "mediaUrl": f"/api/vision/media/{media_id}",
            "fileName": os.path.basename(file.filename or media_id),
            "sizeBytes": total_bytes,
            **meta,
        }
    except HTTPException:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise
    except Exception as exc:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise HTTPException(status_code=400, detail=f"Invalid uploaded video file: {exc}")


@app.api_route("/media/{media_id}", methods=["GET", "HEAD"])
async def serve_media_endpoint(media_id: str, request: Request):
    """
    Serves durable uploaded video clips with strict filename validation and
    HTTP Range (206 Partial Content) support for browser seeking/scrubbing.
    """
    validated = validate_media_id(media_id)
    if not validated:
        raise HTTPException(status_code=400, detail="Invalid media identifier.")

    file_path, media_type, _clip_hash = validated
    if not os.path.isfile(file_path):
        raise HTTPException(status_code=404, detail="Media file not found.")

    file_size = os.path.getsize(file_path)
    range_header = request.headers.get("range")
    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
    }

    if range_header:
        parsed_range = parse_byte_range(range_header, file_size)
        if not parsed_range:
            return Response(
                status_code=416,
                headers={"Content-Range": f"bytes */{file_size}", "Accept-Ranges": "bytes"},
            )
        start, end = parsed_range
        content_len = end - start + 1
        headers = {
            **base_headers,
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Content-Length": str(content_len),
        }
        if request.method == "HEAD":
            return Response(content=b"", status_code=206, media_type=media_type, headers=headers)

        def iter_range():
            remaining = content_len
            with open(file_path, "rb") as f:
                f.seek(start)
                while remaining > 0:
                    data = f.read(min(65536, remaining))
                    if not data:
                        break
                    remaining -= len(data)
                    yield data

        return StreamingResponse(iter_range(), status_code=206, media_type=media_type, headers=headers)

    headers = {**base_headers, "Content-Length": str(file_size)}
    if request.method == "HEAD":
        return Response(content=b"", status_code=200, media_type=media_type, headers=headers)

    def iter_full():
        with open(file_path, "rb") as f:
            while True:
                data = f.read(65536)
                if not data:
                    break
                yield data

    return StreamingResponse(iter_full(), status_code=200, media_type=media_type, headers=headers)


@app.get("/media/{media_ref}/frame")
async def extract_media_frame_endpoint(media_ref: str, t: float = Query(...)):
    """
    Extracts the video frame nearest `t` seconds from a stored clip (`<16hex>.<ext>` or `<16hex>`).
    Uses an independent VideoCapture reader without affecting any live playback.
    """
    validated = validate_media_id(media_ref)
    if validated:
        file_path, _media_type, clip_hash = validated
        media_id = os.path.basename(file_path)
    else:
        file_path = resolve_stored_media_by_hash(media_ref)
        if not file_path:
            raise HTTPException(status_code=404, detail="Media file not found.")
        clip_hash = media_ref
        media_id = os.path.basename(file_path)

    if not os.path.isfile(file_path):
        raise HTTPException(status_code=404, detail="Media file not found.")

    try:
        frame_data = await asyncio.to_thread(extract_media_frame_at_time, file_path, t)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Frame extraction error: {exc}")

    return {
        "status": "ok",
        "mediaId": media_id,
        "clipHash": clip_hash,
        **frame_data,
    }


@app.post("/video/analyze/start")
async def start_video_analysis_job(request: Request):
    """
    Starts (or returns an existing idempotent) background video analysis job without
    blocking the HTTP request or asyncio event loop.
    """
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass

    camera_id = body.get("camera_id") or body.get("cameraId")
    camera_name = body.get("camera_name") or body.get("cameraName")
    clip_hash = body.get("clip_hash") or body.get("clipHash")
    media_url = body.get("media_url") or body.get("mediaUrl")
    video_path = body.get("video_path") or body.get("videoPath")
    clip_name = body.get("clip_name") or body.get("clipName") or body.get("fileName")
    pipeline_version = body.get("pipeline_version") or body.get("pipelineVersion") or DEFAULT_PIPELINE_VERSION
    analysis_id = body.get("analysis_id") or body.get("analysisId")
    step_sec = float(body.get("step_sec", 0.20))

    target_file = None
    if media_url:
        target_file = resolve_video_path_arg(str(media_url))
    if not target_file and clip_hash:
        target_file = resolve_stored_media_by_hash(str(clip_hash))
    if not target_file and video_path:
        target_file = resolve_video_path_arg(str(video_path))

    if not target_file or not os.path.isfile(target_file):
        raise HTTPException(status_code=404, detail="Target video media not found for background analysis.")

    canonical_hash = await asyncio.to_thread(compute_video_content_hash, None, target_file)
    job = video_job_manager.start_job(
        camera_id=camera_id,
        camera_name=camera_name,
        clip_hash=canonical_hash,
        clip_name=clip_name,
        pipeline_version=pipeline_version,
        target_file=target_file,
        requested_analysis_id=analysis_id,
        step_sec=step_sec,
    )
    return video_job_manager.serialize_job(job, include_result=(job.status == "completed"))


@app.get("/video/analyze/status/{job_id}")
async def get_video_analysis_status(job_id: str, include_result: bool = False):
    """Returns real progress and state for a queued/running/completed/failed video analysis job."""
    job = video_job_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail=f"Video analysis job '{job_id}' not found.")
    return video_job_manager.serialize_job(job, include_result=include_result)


@app.post("/video/analyze/cancel/{camera_id}")
async def cancel_video_analysis_for_camera(camera_id: str):
    cancelled = video_job_manager.cancel_by_camera(camera_id)
    return {"status": "ok", "cameraId": camera_id, "cancelledJobs": cancelled}


@app.post("/video/analyze")
async def analyze_video_endpoint(request: Request):
    """
    Backwards-compatible video analysis endpoint: uses canonical SHA-256 content
    hashing across both upload and path ingestion and executes CPU inference in a
    worker thread so /health stays responsive.
    """
    content_type = request.headers.get("content-type", "")
    file = None
    video_path = None
    step_sec = 0.20

    if "application/json" in content_type:
        try:
            body = await request.json()
            video_path = body.get("video_path") or body.get("media_url")
            step_sec = float(body.get("step_sec", 0.20))
        except Exception:
            pass
    elif "multipart/form-data" in content_type or "application/x-www-form-urlencoded" in content_type:
        try:
            form = await request.form()
            file = form.get("file")
            video_path = form.get("video_path")
            if form.get("step_sec"):
                step_sec = float(form.get("step_sec"))
        except Exception:
            pass
    else:
        try:
            body = await request.json()
            video_path = body.get("video_path") or body.get("media_url")
            step_sec = float(body.get("step_sec", 0.20))
        except Exception:
            try:
                form = await request.form()
                file = form.get("file")
                video_path = form.get("video_path")
                if form.get("step_sec"):
                    step_sec = float(form.get("step_sec"))
            except Exception:
                pass

    target_video_file = None
    v_hash = None

    if file is not None:
        chunks = []
        total_len = 0
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            total_len += len(chunk)
            if total_len > MAX_UPLOAD_BYTES:
                raise HTTPException(status_code=413, detail="Uploaded video file exceeds 512 MB limit.")
            chunks.append(chunk)
        contents = b"".join(chunks)
        if not contents:
            raise HTTPException(status_code=400, detail="Uploaded video file is empty.")
        v_hash = compute_video_content_hash(raw_bytes=contents)
        ext = infer_video_extension(getattr(file, "filename", None), getattr(file, "content_type", None)) or ".mp4"
        target_video_file = os.path.join(UPLOAD_DIR, f"{v_hash}{ext}")
        if not os.path.exists(target_video_file):
            tmp_upload = os.path.join(UPLOAD_DIR, f".tmp-{uuid.uuid4().hex}{ext}")
            with open(tmp_upload, "wb") as f:
                f.write(contents)
            os.replace(tmp_upload, target_video_file)
    elif video_path:
        target_video_file = resolve_video_path_arg(video_path)
        if not target_video_file:
            raise HTTPException(status_code=404, detail=f"Video path '{video_path}' not found.")
        v_hash = await asyncio.to_thread(compute_video_content_hash, None, target_video_file)
    else:
        raise HTTPException(status_code=400, detail="Either 'file' upload or 'video_path' is required.")

    try:
        return await asyncio.to_thread(run_video_analysis_sync, target_video_file, v_hash, step_sec)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/anpr/read-crop")
async def anpr_read_crop(request: Request):
    """
    Server-side ANPR endpoint: localizes and reads license plate from vehicle crop
    using Fast-ALPR (YOLOv9) + RapidOCR fallback + CLAHE upscaling + PlateValidator.
    """
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass

    b64 = body.get("cropBase64") or body.get("image") or body.get("frame")
    track_id = body.get("track_id")
    min_w = int(body.get("min_w", 35))
    min_h = int(body.get("min_h", 12))

    if not b64:
        raise HTTPException(status_code=400, detail="Missing cropBase64 image.")

    clean_b64 = b64.split(",")[-1]
    decoded = base64.b64decode(clean_b64)
    nparr = np.frombuffer(decoded, np.uint8)
    crop_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if crop_bgr is None or crop_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Could not decode image.")

    vehicle_class = body.get("vehicle_class") or body.get("class")
    engine = FastALPREngine.get_instance()
    t0 = time.perf_counter()
    res = await asyncio.to_thread(engine.process_vehicle_crop, crop_bgr, min_w, min_h, vehicle_class, track_id)
    dur_ms = (time.perf_counter() - t0) * 1000.0
    detector = get_shared_detector()
    detector.async_anpr.record_ocr_result(res, dur_ms, vehicle_increment=1)

    return {
        "status": "ok",
        "plateText": res.plateText,
        "rawOcrText": res.rawOcrText,
        "confidence": res.confidence,
        "isReadable": res.isReadable,
        "isValidFormat": res.isValidFormat,
        "isIncompleteCandidate": res.isIncompleteCandidate,
        "formatType": res.formatType,
        "validationStatus": res.validationStatus,
        "recognitionState": res.recognitionState,
        "stateCode": res.stateCode,
        "plateNumber": res.plateNumber,
        "plateCropDataUrl": res.plateCropDataUrl or res.cropDataUrl,
        "vehicleCropDataUrl": res.vehicleCropDataUrl,
        "charConfidences": res.charConfidences,
        "scaleUsed": res.scaleUsed,
        "attempts": res.attempts,
        "isDistanceGated": res.isDistanceGated,
        "processedAt": res.processedAt,
        "track_id": track_id,
        "isDualRow": res.isDualRow,
        "stateName": res.stateName,
        "rtoOffice": res.rtoOffice,
        "ocrModel": res.ocrModel,
        "vehicleClass": res.vehicleClass,
        "vehicleColor": res.vehicleColor,
        "vehicleColorHex": res.vehicleColorHex,
        "vehicleCategory": res.vehicleCategory,
        "bodyType": res.bodyType,
        "visualCharacteristics": res.visualCharacteristics,
        "latencyMs": round(dur_ms, 1),
        "telemetry": detector.async_anpr.get_telemetry(),
    }


@app.get("/anpr/telemetry")
async def anpr_telemetry():
    """Returns real-time processing statistics for high-traffic ANPR telemetry."""
    detector = get_shared_detector()
    return {
        "status": "ok",
        "telemetry": detector.async_anpr.get_telemetry(),
        "timestamp": int(time.time() * 1000),
    }


@app.post("/anpr/read-plate")
async def anpr_read_plate(request: Request):
    """
    Direct cropped license plate OCR endpoint using Awiros Indian ANPR-OCR model
    with Indian statutory registration format verification (single-row & dual-row).
    """
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass

    b64 = body.get("cropBase64") or body.get("image") or body.get("plateCrop")
    if not b64:
        raise HTTPException(status_code=400, detail="Missing plateCrop image.")

    clean_b64 = b64.split(",")[-1]
    decoded = base64.b64decode(clean_b64)
    nparr = np.frombuffer(decoded, np.uint8)
    plate_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if plate_bgr is None or plate_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Could not decode plate image.")

    h, w = plate_bgr.shape[:2]
    ar = float(w) / float(max(1, h))
    is_dual = body.get("is_dual_row", ar < 2.1)

    from app.services.anpr import (
        FastALPREngine,
        PlateValidator,
        bgr_to_base64_jpeg,
        determine_recognition_state,
        is_incomplete_plate_fragment,
        preprocess_plate_crop,
        query_awiros_ocr,
    )

    def _run_direct_plate_ocr():
        t_start = time.perf_counter()
        ocr_engine = "Awiros ANPR-OCR (PP-OCRv5)"
        awiros_res = query_awiros_ocr(plate_bgr, is_dual_row=is_dual)
        prep = preprocess_plate_crop(plate_bgr)
        if awiros_res is None or not awiros_res.get("text"):
            awiros_res = query_awiros_ocr(prep, is_dual_row=is_dual)

        text = awiros_res.get("text", "") if awiros_res else ""
        conf = float(awiros_res.get("confidence", 0.0)) if awiros_res else 0.0
        char_confs = awiros_res.get("char_confidences") if awiros_res else None
        detected_dual = bool(awiros_res.get("is_dual_row", is_dual)) if awiros_res else is_dual

        if not text:
            try:
                eng = FastALPREngine.get_instance()
                if getattr(eng, "_rapid_ocr", None) is None:
                    from rapidocr_onnxruntime import RapidOCR
                    eng._rapid_ocr = RapidOCR()
                ocr_out, _ = eng._rapid_ocr(prep)
                if ocr_out and len(ocr_out) > 0:
                    text = ocr_out[0][1]
                    conf = float(ocr_out[0][2]) * 100.0
                    clean_r = PlateValidator.clean_text(text)
                    char_confs = [round(conf, 1)] * len(clean_r)
                    ocr_engine = "RapidOCR (Fallback)"
            except Exception:
                pass

        return text, conf, char_confs, detected_dual, ocr_engine, (time.perf_counter() - t_start) * 1000.0

    text, conf, char_confs, detected_dual, ocr_engine, dur_ms = await asyncio.to_thread(_run_direct_plate_ocr)

    raw_clean = PlateValidator.clean_text(text)
    valid_info = PlateValidator.validate_indian_registration(raw_clean)
    rec_state, vstatus = determine_recognition_state(
        plate_text=raw_clean,
        confidence=conf,
        is_valid_format=valid_info["is_valid"],
        char_confs=char_confs,
        vote_count=1,
        is_distance_gated=False,
    )
    is_readable = rec_state != "UNREADABLE"
    is_incomplete = is_incomplete_plate_fragment(raw_clean, valid_info) if is_readable else False
    is_valid = bool(rec_state in ["CONFIRMED", "TENTATIVE"] and valid_info["is_valid"] and not is_incomplete)
    display_plate = raw_clean if is_readable else ""

    detector = get_shared_detector()
    with detector.async_anpr._lock:
        detector.async_anpr.telemetry["total_latency_ms"] += dur_ms
        detector.async_anpr.telemetry["ocr_tasks_completed"] += 1
        detector.async_anpr.telemetry["total_plates_detected"] += 1
        if is_readable and display_plate:
            if is_valid:
                detector.async_anpr.telemetry["ocr_recognized_count"] += 1
            else:
                detector.async_anpr.telemetry["needs_review_count"] += 1
        else:
            detector.async_anpr.telemetry["unreadable_plates_count"] += 1

    return {
        "status": "ok",
        "plateText": display_plate,
        "rawOcrText": raw_clean or None,
        "confidence": round(conf, 1),
        "isReadable": is_readable,
        "isValidFormat": is_valid,
        "isIncompleteCandidate": is_incomplete,
        "formatType": valid_info["format_type"] if is_valid else "invalid",
        "validationStatus": vstatus,
        "recognitionState": rec_state,
        "stateCode": valid_info.get("state_code"),
        "stateName": valid_info.get("state_name"),
        "rtoCode": valid_info.get("rto_code"),
        "rtoOffice": valid_info.get("rto_office"),
        "series": valid_info.get("series"),
        "plateNumber": display_plate,
        "plateCropDataUrl": bgr_to_base64_jpeg(plate_bgr, quality=90),
        "charConfidences": char_confs if is_readable else None,
        "isDualRow": detected_dual,
        "ocrModel": ocr_engine if raw_clean else "None (Unrecognized)",
        "latencyMs": round(dur_ms, 1),
        "processedAt": int(time.time() * 1000),
    }


@app.post("/anpr/detect-image")
async def anpr_detect_image(request: Request):
    """
    Image Upload ANPR endpoint:
    Detects all vehicles and extracts all license plates from an uploaded static image.
    Uses FastALPR localization + Awiros Indian ANPR-OCR + statutory format validation.
    """
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass

    b64 = body.get("imageBase64") or body.get("image") or body.get("frame")
    if not b64:
        raise HTTPException(status_code=400, detail="Missing imageBase64 data.")

    clean_b64 = b64.split(",")[-1]
    decoded = base64.b64decode(clean_b64)
    nparr = np.frombuffer(decoded, np.uint8)
    img_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if img_bgr is None or img_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Could not decode image.")

    from app.services.anpr import detect_image_plates
    t0 = time.time()
    detector = get_shared_detector()
    plate_items = await asyncio.to_thread(detect_image_plates, img_bgr, detector=detector)
    elapsed_ms = round((time.time() - t0) * 1000, 1)

    return {
        "status": "ok",
        "totalVehicles": len(plate_items),
        "platesDetected": len([p for p in plate_items if p.isReadable]),
        "validFormatsCount": len([p for p in plate_items if p.isValidFormat]),
        "latencyMs": elapsed_ms,
        "results": [p.dict() for p in plate_items],
    }


@app.get("/registry/vahan/{plate_number}")
async def lookup_vahan_registry(plate_number: str):
    """
    Official Parivahan / VAHAN vehicle registry lookup endpoint.
    Strictly checks PARIVAHAN_API_KEY and DPDP Act compliance.
    """
    from app.services.parivahan import ParivahanRegistryService
    return ParivahanRegistryService.lookup_vehicle(plate_number)


@app.get("/weapons/status")
async def get_weapon_status():
    """Returns the operational status of the experimental Weapon Detection (Beta) module."""
    det = get_shared_detector()
    wd = det.weapon_detector
    return {
        "status": "ok" if wd.is_loaded else "unavailable",
        "operational": bool(wd.enabled and wd.is_loaded),
        "enabled": wd.enabled,
        "is_loaded": wd.is_loaded,
        "message": "Model loaded and active" if wd.is_loaded else "UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED",
        "model_path": wd.model_path,
        "conf_threshold": wd.conf_threshold,
        "min_consecutive_frames": wd.min_consecutive_frames,
        "min_pixel_size": wd.min_pixel_size,
        "active_tracks_count": len(wd.active_tracks),
    }


@app.post("/weapons/toggle")
async def toggle_weapon_detection(request: Request):
    """Dynamically enables or disables the weapon detection pipeline when real model weights exist."""
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass

    det = get_shared_detector()
    wd = det.weapon_detector
    enable = bool(body.get("enabled", not wd.enabled))
    active_after = wd.set_enabled(enable)
    if enable and not active_after:
        return {
            "status": "unavailable",
            "operational": False,
            "enabled": False,
            "is_loaded": False,
            "message": "UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED",
        }
    return {
        "status": "ok" if wd.is_loaded else "unavailable",
        "operational": bool(wd.enabled and wd.is_loaded),
        "enabled": wd.enabled,
        "is_loaded": wd.is_loaded,
        "message": "Weapon detection active" if wd.enabled else "Weapon detection disabled",
    }


@app.post("/weapons/detect")
async def detect_weapons(request: Request):
    """Runs weapon detection stage on an uploaded frame with current tracking context."""
    det = get_shared_detector()
    wd = det.weapon_detector
    if not wd.is_loaded:
        return {
            "status": "unavailable",
            "operational": False,
            "message": "UNAVAILABLE — MODEL WEIGHTS NOT CONFIGURED",
            "weapons": [],
            "count": 0,
            "entities_count": 0,
        }

    body = {}
    try:
        body = await request.json()
    except Exception:
        pass

    b64 = body.get("frameBase64") or body.get("image") or body.get("frame")
    if not b64:
        raise HTTPException(status_code=400, detail="Missing frameBase64 image.")

    clean_b64 = b64.split(",")[-1]
    decoded = base64.b64decode(clean_b64)
    nparr = np.frombuffer(decoded, np.uint8)
    frame_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if frame_bgr is None or frame_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Could not decode image.")

    t_sec = float(body.get("timestamp_sec", time.time()))
    zones = body.get("zones", [])

    entities, plates, weapons = await asyncio.to_thread(
        det.process_frame,
        frame_bgr,
        t_sec,
        zones,
        True,
    )

    return {
        "status": "ok",
        "operational": True,
        "weapons": [w.model_dump() if hasattr(w, "model_dump") else w.dict() for w in weapons],
        "count": len(weapons),
        "entities_count": len(entities),
    }



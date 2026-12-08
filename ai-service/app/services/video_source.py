import asyncio
from collections import deque
import ipaddress
import os
import queue
import re
import socket
import threading
import time
from typing import Callable, Optional
from urllib.parse import urlparse, urlunparse
import cv2
import numpy as np
from fastapi import WebSocket

from app.config import settings
from app.models.schemas import FrameStreamPayload, StreamPerformanceStats, VirtualZone
from app.services.detector import SurveillanceDetector
from app.services.low_light import compute_frame_luminance, apply_clahe_enhancement
from app.services.core_client import CoreServiceClient
from app.services.zones import ZoneBreachMonitor


_METADATA_HOSTS = {"169.254.169.254", "metadata.google.internal", "metadata.goog"}
_CREDENTIALS_URL_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s]+@)")


def sanitize_stream_url(url: str) -> str:
    """Redacts embedded user:password@ credentials from stream URLs for safe logging & API output."""
    if not url:
        return ""
    try:
        parsed = urlparse(url.strip())
        if parsed.username is not None or parsed.password is not None:
            netloc_host = parsed.hostname or ""
            if parsed.port:
                netloc_host = f"{netloc_host}:{parsed.port}"
            masked_netloc = f"***:***@{netloc_host}"
            return urlunparse((parsed.scheme, masked_netloc, parsed.path, parsed.params, parsed.query, ""))
    except Exception:
        pass
    return _CREDENTIALS_URL_RE.sub(r"\1***:***@", url.strip())


def validate_stream_url_safety(url: str) -> tuple[bool, Optional[str], Optional[str]]:
    """
    Validates protocol syntax and prevents cloud metadata SSRF.
    Allows local loopback/LAN RTSP/HTTP CCTV streams unless BLOCK_PRIVATE_STREAMS=true.
    """
    clean = (url or "").strip()
    if not clean:
        return False, "INVALID_URL", "Stream URL is required."
    try:
        parsed = urlparse(clean)
    except Exception:
        return False, "INVALID_URL", "Malformed stream URL."

    scheme = (parsed.scheme or "").lower()
    if scheme not in ("rtsp", "http", "https"):
        return False, "INVALID_URL", "Invalid stream protocol. Expected rtsp:// or http(s)://."

    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False, "INVALID_URL", f"Stream URL missing valid hostname ({sanitize_stream_url(clean)})."

    if host in _METADATA_HOSTS:
        return False, "INVALID_URL", "Blocked access to cloud metadata endpoint."

    try:
        ip_obj = ipaddress.ip_address(host)
        if ip_obj.is_link_local:
            return False, "INVALID_URL", "Blocked access to link-local metadata IP range."
        if os.getenv("BLOCK_PRIVATE_STREAMS", "").lower() == "true" and (ip_obj.is_private or ip_obj.is_loopback):
            return False, "INVALID_URL", "Private/loopback stream endpoints are blocked by server policy."
    except ValueError:
        pass

    return True, None, None


def probe_stream_endpoint(url: str) -> dict:
    """
    Blocking stream probe designed to run inside `asyncio.to_thread`.
    Tests protocol/safety, TCP reachability, OpenCV open+first-frame read, and extracts real metadata.
    Never invents fake 25fps / 1920x1080 / H.264 when stream is unreachable or undecodable.
    """
    clean_url = (url or "").strip()
    safe_url = sanitize_stream_url(clean_url)
    is_rtsp = clean_url.lower().startswith("rtsp://")
    protocol = "RTSP" if is_rtsp else "HTTP/HLS"

    safe, err_code, err_msg = validate_stream_url_safety(clean_url)
    if not safe:
        return {
            "status": "error",
            "errorCode": err_code,
            "valid": False,
            "reachable": False,
            "protocol": protocol,
            "message": err_msg or f"Invalid stream URL ({safe_url}).",
        }

    parsed = urlparse(clean_url)
    host = parsed.hostname or ""
    default_port = 554 if is_rtsp else (443 if clean_url.lower().startswith("https://") else 80)
    port = parsed.port or default_port

    try:
        with socket.create_connection((host, port), timeout=1.5):
            pass
    except socket.timeout:
        return {
            "status": "unreachable",
            "errorCode": "TIMEOUT",
            "valid": False,
            "reachable": False,
            "protocol": protocol,
            "message": f"Connection timed out reaching {safe_url}.",
        }
    except OSError as exc:
        return {
            "status": "unreachable",
            "errorCode": "UNREACHABLE",
            "valid": False,
            "reachable": False,
            "protocol": protocol,
            "message": f"Unable to connect to {safe_url}: {exc.strerror or str(exc)}",
        }

    # Apply FFmpeg RTSP/HTTP open/read timeouts before instantiating VideoCapture
    prev_opts = os.environ.get("OPENCV_FFMPEG_CAPTURE_OPTIONS")
    if is_rtsp:
        os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp|stimeout;3000000"

    cap = None
    try:
        cap = cv2.VideoCapture(clean_url, cv2.CAP_FFMPEG)
        try:
            cap.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 3000)
            cap.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, 3000)
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 2)
        except Exception:
            pass

        if not cap.isOpened():
            has_creds = parsed.username is not None
            return {
                "status": "unreachable",
                "errorCode": "AUTH_FAILURE" if (is_rtsp and has_creds) else "UNSUPPORTED_STREAM",
                "valid": False,
                "reachable": True,
                "protocol": protocol,
                "message": (
                    f"Stream rejected credentials or failed RTSP handshake ({safe_url})."
                    if (is_rtsp and has_creds)
                    else f"Connected to {host}:{port}, but stream format/codec is unsupported or closed ({safe_url})."
                ),
            }

        ret, frame = cap.read()
        if not ret or frame is None:
            return {
                "status": "error",
                "errorCode": "UNSUPPORTED_STREAM",
                "valid": False,
                "reachable": True,
                "protocol": protocol,
                "message": f"Stream opened but no decodable video frames arrived ({safe_url}).",
            }

        h, w = frame.shape[:2]
        cap_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        fps_measured = round(cap_fps, 1) if 0.5 <= cap_fps <= 120.0 else None

        fourcc_int = int(cap.get(cv2.CAP_PROP_FOURCC) or 0)
        codec = None
        if fourcc_int > 0:
            chars = "".join([chr((fourcc_int >> (8 * i)) & 0xFF) for i in range(4)]).strip("\x00 ")
            if chars and all(32 <= ord(c) < 127 for c in chars):
                codec = chars

        return {
            "status": "ok",
            "errorCode": None,
            "valid": True,
            "reachable": True,
            "protocol": protocol,
            "resolution": f"{w}x{h}",
            "width": w,
            "height": h,
            "fps": fps_measured,
            "codec": codec or "UNKNOWN",
            "message": "Stream endpoint validated and verified with live decodable frame.",
        }
    except Exception as exc:
        msg = str(exc)
        err_code = "AUTH_FAILURE" if ("401" in msg or "403" in msg or "unauth" in msg.lower()) else "UNSUPPORTED_STREAM"
        return {
            "status": "error",
            "errorCode": err_code,
            "valid": False,
            "reachable": True,
            "protocol": protocol,
            "message": f"Failed probing media stream ({safe_url}): {msg}",
        }
    finally:
        if prev_opts is None:
            os.environ.pop("OPENCV_FFMPEG_CAPTURE_OPTIONS", None)
        else:
            os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = prev_opts
        if cap is not None:
            try:
                cap.release()
            except Exception:
                pass


class ActiveVideoSource:
    def __init__(
        self,
        source_id: str,
        source_type: str,
        source_url: str,
        loop: bool = True,
        zones: Optional[list[VirtualZone]] = None,
        loop_getter: Optional[Callable[[], Optional[asyncio.AbstractEventLoop]]] = None,
        temp_file_path: Optional[str] = None,
    ):
        self.source_id = source_id
        self.source_type = source_type
        self.source_url = source_url
        self.safe_url = sanitize_stream_url(source_url)
        self.loop = loop
        self._loop_getter = loop_getter
        self._temp_file_path = temp_file_path

        self.running = False
        self.capture_thread: Optional[threading.Thread] = None
        self.process_thread: Optional[threading.Thread] = None
        self.detector = SurveillanceDetector()
        self.zone_monitor = ZoneBreachMonitor(debounce_frames=3)
        if zones:
            self.zone_monitor.set_zones(zones)

        # Real-time bounded frame queue (maxsize 2 drops oldest frame instead of building RTSP lag)
        self.frame_queue: queue.Queue = queue.Queue(maxsize=2)

        # Shared latest state (protected by lock)
        self.lock = threading.Lock()
        self.latest_frame_bgr: Optional[np.ndarray] = None
        self.latest_frame_jpeg: Optional[bytes] = None
        self.latest_payload: Optional[FrameStreamPayload] = None
        self.fps: float = 0.0
        self.width: int = 0
        self.height: int = 0
        self.total_frames: int = 0
        self.frames_dropped: int = 0
        self.unique_track_ids: set[int] = set()
        self.total_frame_detections: int = 0
        self._latency_samples_ms: deque[float] = deque(maxlen=120)
        self._process_timestamps: deque[float] = deque(maxlen=60)
        self.last_frame_at: Optional[float] = None
        self.status: str = "connecting"
        self.error_code: Optional[str] = None
        self.error_message: Optional[str] = None

        # Connected WebSocket clients for this source
        self.subscribers: set[WebSocket] = set()

    def start(self):
        self.running = True
        self.capture_thread = threading.Thread(target=self._capture_loop, daemon=True, name=f"cap-{self.source_id}")
        self.process_thread = threading.Thread(target=self._process_loop, daemon=True, name=f"proc-{self.source_id}")
        self.capture_thread.start()
        self.process_thread.start()

    def stop(self):
        self.running = False
        if self.capture_thread and self.capture_thread.is_alive():
            self.capture_thread.join(timeout=2.0)
        if self.process_thread and self.process_thread.is_alive():
            self.process_thread.join(timeout=2.0)

        while not self.frame_queue.empty():
            try:
                self.frame_queue.get_nowait()
            except queue.Empty:
                break

        with self.lock:
            self.latest_frame_bgr = None
            self.latest_frame_jpeg = None
            self.latest_payload = None
            self.status = "stopped"

        loop = self._loop_getter() if self._loop_getter else None
        for ws in list(self.subscribers):
            if loop and not loop.is_closed():
                try:
                    asyncio.run_coroutine_threadsafe(ws.close(code=1001), loop)
                except Exception:
                    pass
        self.subscribers.clear()

        try:
            self.detector.async_anpr.shutdown()
        except Exception:
            pass

        if self._temp_file_path and os.path.isfile(self._temp_file_path):
            try:
                os.remove(self._temp_file_path)
            except OSError:
                pass

    def update_zones(self, zones: list[VirtualZone]):
        self.zone_monitor.set_zones(zones)

    def _open_capture(self) -> tuple[Optional[cv2.VideoCapture], Optional[str], Optional[str]]:
        if self.source_type == "webcam":
            try:
                idx = int(self.source_url)
            except ValueError:
                return None, "INVALID_URL", f"Invalid webcam index '{self.safe_url}'."
            cap = cv2.VideoCapture(idx)
        else:
            safe, err_code, err_msg = validate_stream_url_safety(self.source_url) if self.source_type != "file" else (True, None, None)
            if not safe:
                return None, err_code, err_msg
            if self.source_type in ("rtsp", "http", "stream"):
                os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp|stimeout;3000000"
                cap = cv2.VideoCapture(self.source_url, cv2.CAP_FFMPEG)
            else:
                cap = cv2.VideoCapture(self.source_url)

        try:
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 2)
            cap.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 3000)
            cap.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, 3000)
        except Exception:
            pass

        if not cap.isOpened():
            try:
                cap.release()
            except Exception:
                pass
            if self.source_type == "file":
                return None, "UNSUPPORTED_STREAM", f"Unable to open video file ({self.safe_url})."
            return None, "UNREACHABLE", f"Unable to connect to media stream ({self.safe_url})."

        cap_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        self.fps = round(cap_fps, 1) if 0.5 <= cap_fps <= 120.0 else 0.0
        self.width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        self.height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        return cap, None, None

    def _push_frame_bounded(self, frame: np.ndarray, mono_ts: float):
        item = (frame, mono_ts)
        try:
            self.frame_queue.put_nowait(item)
        except queue.Full:
            # Drop oldest stale frame and push newest
            try:
                self.frame_queue.get_nowait()
                with self.lock:
                    self.frames_dropped += 1
            except queue.Empty:
                pass
            try:
                self.frame_queue.put_nowait(item)
            except queue.Full:
                with self.lock:
                    self.frames_dropped += 1

    def _capture_loop(self):
        reconnect_attempts = 0
        is_stream = self.source_type in ("rtsp", "http", "stream")

        while self.running:
            cap, err_code, err_msg = self._open_capture()
            if not cap:
                with self.lock:
                    self.error_code = err_code
                    self.error_message = err_msg
                    self.status = "error"
                reconnect_attempts += 1
                if is_stream and err_code not in ("INVALID_URL", "AUTH_FAILURE") and reconnect_attempts <= 8:
                    time.sleep(min(10.0, 1.5 * reconnect_attempts))
                    continue
                self.running = False
                break

            with self.lock:
                self.status = "active"
                self.error_code = None
                self.error_message = None
            reconnect_attempts = 0
            source_pace_delay = (1.0 / self.fps) if (self.source_type == "file" and 1.0 <= self.fps <= 60.0) else 0.0

            eof_reached = False
            while self.running and cap.isOpened():
                t0 = time.monotonic()
                ret, frame = cap.read()
                if not ret or frame is None:
                    if self.source_type == "file" and self.loop:
                        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                        continue
                    if self.source_type == "file" and not self.loop:
                        eof_reached = True
                        break
                    with self.lock:
                        self.status = "disconnected"
                        self.error_code = "DISCONNECTED"
                        self.error_message = f"Stream disconnected cleanly or lost packets ({self.safe_url})."
                    break

                self._push_frame_bounded(frame, time.monotonic())

                if source_pace_delay > 0:
                    elapsed = time.monotonic() - t0
                    sleep_s = source_pace_delay - elapsed
                    if sleep_s > 0:
                        time.sleep(sleep_s)

            try:
                cap.release()
            except Exception:
                pass

            if eof_reached:
                with self.lock:
                    self.status = "stopped"
                self.running = False
                break

            if self.running and is_stream:
                reconnect_attempts += 1
                time.sleep(min(10.0, 1.5 * reconnect_attempts))
            else:
                self.running = False
                break

    def _compute_stats_locked(self, active_count: int) -> StreamPerformanceStats:
        samples = sorted(self._latency_samples_ms)
        avg_ms = round(sum(samples) / len(samples), 1) if samples else 0.0
        p50_ms = round(samples[len(samples) // 2], 1) if samples else 0.0
        p95_ms = round(samples[min(len(samples) - 1, int(len(samples) * 0.95))], 1) if samples else 0.0

        proc_fps = 0.0
        if len(self._process_timestamps) >= 2:
            span = self._process_timestamps[-1] - self._process_timestamps[0]
            if span > 0.001:
                proc_fps = round((len(self._process_timestamps) - 1) / span, 2)

        return StreamPerformanceStats(
            source_fps=round(self.fps, 1),
            processed_fps=proc_fps,
            avg_latency_ms=avg_ms,
            p50_latency_ms=p50_ms,
            p95_latency_ms=p95_ms,
            frames_processed=self.total_frames,
            frames_dropped=self.frames_dropped,
            active_tracks=active_count,
            currently_visible=active_count,
            unique_tracked=len(self.unique_track_ids),
            total_frame_detections=self.total_frame_detections,
        )

    def _process_loop(self):
        frame_idx = 0
        while self.running:
            try:
                frame, _cap_ts = self.frame_queue.get(timeout=0.25)
            except queue.Empty:
                continue

            proc_start = time.perf_counter()
            wall_sec = time.time()
            frame_idx += 1

            avg_lum = compute_frame_luminance(frame)
            is_night = avg_lum < settings.LOW_LIGHT_LUMINANCE_THRESHOLD
            processed_frame = (
                apply_clahe_enhancement(frame)
                if (is_night and settings.ENABLE_LOW_LIGHT_CLAHE)
                else frame
            )

            entities, plates = self.detector.process_frame(processed_frame, wall_sec)
            zone_events = self.zone_monitor.update(entities, wall_sec)
            if zone_events:
                main_loop = self._loop_getter() if self._loop_getter else None
                if main_loop and not main_loop.is_closed():
                    client = CoreServiceClient()
                    for ev in zone_events:
                        try:
                            asyncio.run_coroutine_threadsafe(client.post_zone_event(ev, self.source_id), main_loop)
                        except Exception:
                            pass

            _, jpeg_buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            jpeg_bytes = jpeg_buf.tobytes()

            proc_ms = (time.perf_counter() - proc_start) * 1000.0
            mono_now = time.monotonic()

            with self.lock:
                self.width = frame.shape[1]
                self.height = frame.shape[0]
                self.total_frames = frame_idx
                self.last_frame_at = mono_now
                self._latency_samples_ms.append(proc_ms)
                self._process_timestamps.append(mono_now)
                for e in entities:
                    self.unique_track_ids.add(e.id)
                self.total_frame_detections += len(entities)
                stats = self._compute_stats_locked(len(entities))

                payload = FrameStreamPayload(
                    frame_index=frame_idx,
                    timestamp=int(wall_sec * 1000),
                    width=self.width,
                    height=self.height,
                    is_night_mode=is_night,
                    average_luminance=round(avg_lum, 1),
                    entities=entities,
                    zone_events=zone_events,
                    plates=plates,
                    weapons=getattr(self.detector, "latest_weapons", []),
                    stats=stats,
                )
                self.latest_frame_bgr = frame
                self.latest_frame_jpeg = jpeg_bytes
                self.latest_payload = payload

            self._broadcast_payload(payload)

    def _broadcast_payload(self, payload: FrameStreamPayload):
        if not self.subscribers:
            return
        loop = self._loop_getter() if self._loop_getter else None
        if loop is None or loop.is_closed():
            return

        json_str = payload.model_dump_json(by_alias=True)
        dead_sockets = set()

        for ws in list(self.subscribers):
            try:
                asyncio.run_coroutine_threadsafe(ws.send_text(json_str), loop)
            except Exception:
                dead_sockets.add(ws)

        for dead in dead_sockets:
            self.subscribers.discard(dead)

    def get_stats(self) -> StreamPerformanceStats:
        with self.lock:
            active_cnt = len(self.latest_payload.entities) if self.latest_payload else 0
            return self._compute_stats_locked(active_cnt)

    def get_latest_jpeg(self) -> Optional[bytes]:
        with self.lock:
            return self.latest_frame_jpeg

    def get_latest_state(self) -> Optional[FrameStreamPayload]:
        with self.lock:
            return self.latest_payload


class VideoSourceManager:
    def __init__(self):
        self.sources: dict[str, ActiveVideoSource] = {}
        self._event_loop: Optional[asyncio.AbstractEventLoop] = None

    def set_event_loop(self, loop: Optional[asyncio.AbstractEventLoop]):
        self._event_loop = loop

    def get_event_loop(self) -> Optional[asyncio.AbstractEventLoop]:
        return self._event_loop

    def add_source(
        self,
        source_id: str,
        source_type: str,
        source_url: str,
        loop: bool = True,
        zones: Optional[list[VirtualZone]] = None,
        temp_file_path: Optional[str] = None,
    ) -> ActiveVideoSource:
        if source_id in self.sources:
            self.sources[source_id].stop()

        source = ActiveVideoSource(
            source_id=source_id,
            source_type=source_type,
            source_url=source_url,
            loop=loop,
            zones=zones,
            loop_getter=self.get_event_loop,
            temp_file_path=temp_file_path,
        )
        source.start()
        self.sources[source_id] = source
        return source

    def get_source(self, source_id: str) -> Optional[ActiveVideoSource]:
        return self.sources.get(source_id)

    def remove_source(self, source_id: str) -> bool:
        source = self.sources.pop(source_id, None)
        if source:
            source.stop()
            return True
        return False

    def list_sources(self) -> list[dict]:
        result = []
        for s in self.sources.values():
            stats = s.get_stats()
            result.append(
                {
                    "source_id": s.source_id,
                    "source_type": s.source_type,
                    "source_url": s.safe_url,
                    "status": s.status,
                    "fps": round(s.fps, 1),
                    "width": s.width,
                    "height": s.height,
                    "total_frames": s.total_frames,
                    "stream_url": f"/api/vision/stream/{s.source_id}",
                    "frame_url": f"/api/vision/frame/{s.source_id}",
                    "ws_url": f"/api/vision/ws/{s.source_id}",
                    "error_code": s.error_code,
                    "error_message": s.error_message,
                    "stats": stats.model_dump(),
                }
            )
        return result

    def shutdown_all(self):
        for s in list(self.sources.values()):
            s.stop()
        self.sources.clear()

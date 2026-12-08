"""
Awiros ANPR-OCR Microservice for Indian License Plates
Model: Awiros/anpr-ocr (PP-OCRv5 SVTR_HGNet + PPHGNetV2_B4)
Runs in isolated Python 3.11 environment with PaddlePaddle 3.3.
"""

import os
import sys
import copy
import base64
import time
import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from typing import List, Optional, Dict, Any

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException, Request, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent
PPOCR_DIR = BASE_DIR / "PaddleOCR"
if str(PPOCR_DIR) not in sys.path:
    sys.path.insert(0, str(PPOCR_DIR))

import paddle
from safetensors.numpy import load_file
from ppocr.modeling.architectures import build_model as ppocr_build_model
from ppocr.postprocess import build_post_process

# Configure device
device = "cpu"
if paddle.is_compiled_with_cuda():
    try:
        paddle.set_device("gpu")
        device = "gpu"
    except Exception:
        paddle.set_device("cpu")
else:
    paddle.set_device("cpu")

CTC_NUM_CLASSES = 64
NRTR_NUM_CLASSES = 67

MODEL_CONFIG = {
    "Architecture": {
        "model_type": "rec",
        "algorithm": "SVTR_HGNet",
        "Transform": None,
        "Backbone": {"name": "PPHGNetV2_B4", "text_rec": True},
        "Head": {
            "name": "MultiHead",
            "out_channels_list": {
                "CTCLabelDecode": CTC_NUM_CLASSES,
                "NRTRLabelDecode": NRTR_NUM_CLASSES,
            },
            "head_list": [
                {
                    "CTCHead": {
                        "Neck": {
                            "name": "svtr",
                            "dims": 120,
                            "depth": 2,
                            "hidden_dims": 120,
                            "kernel_size": [1, 3],
                            "use_guide": True,
                        },
                        "Head": {"fc_decay": 1e-05},
                    }
                },
                {"NRTRHead": {"nrtr_dim": 384, "max_text_length": 25}},
            ],
        },
    },
}

IMAGE_SHAPE = [3, 48, 320]

@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_ocr_engine()
    yield


app = FastAPI(title="Awiros Indian ANPR-OCR Service", version="1.0.0", lifespan=lifespan)

_allowed_origins = [
    origin.strip()
    for origin in os.environ.get(
        "AWIROS_CORS_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,http://localhost:3001,http://127.0.0.1:3001,http://localhost:8000,http://127.0.0.1:8000",
    ).split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-Service-Token"],
)

model = None
post_process = None


def load_ocr_engine():
    global model, post_process
    dict_path = str(BASE_DIR / "en_dict.txt")
    weights_path = str(BASE_DIR / "model.safetensors")

    if not os.path.exists(dict_path) or not os.path.exists(weights_path):
        raise FileNotFoundError("Missing en_dict.txt or model.safetensors in awiros-service directory")

    post_process = build_post_process({
        "name": "CTCLabelDecode",
        "character_dict_path": dict_path,
        "use_space_char": True,
    })

    cfg = copy.deepcopy(MODEL_CONFIG)
    m = ppocr_build_model(cfg["Architecture"])
    m.eval()

    np_state = load_file(weights_path)
    state_dict = {k: paddle.to_tensor(v) for k, v in np_state.items()}
    m.set_state_dict(state_dict)
    model = m
    print(f"[AwirosOCR] Successfully loaded model weights on {device}")


def _infer_single_crop(crop_bgr: np.ndarray) -> tuple[str, float]:
    tensor = paddle.to_tensor(np.expand_dims(preprocess_image(crop_bgr), axis=0))
    with paddle.no_grad():
        preds = model(tensor)
    if isinstance(preds, dict):
        pred_tensor = preds.get("ctc", next(iter(preds.values())))
    elif isinstance(preds, (list, tuple)):
        pred_tensor = preds[0]
    else:
        pred_tensor = preds
    post_res = post_process(pred_tensor.numpy())
    if isinstance(post_res, (list, tuple)) and len(post_res) > 0:
        return str(post_res[0][0] or ""), float(post_res[0][1] or 0.0)
    return "", 0.0


def _run_ocr_sync(img_bgr: np.ndarray, is_dual_row_override: Optional[bool] = None) -> dict:
    if model is None or post_process is None:
        load_ocr_engine()

    start_t = time.perf_counter()
    h, w = img_bgr.shape[:2]
    aspect_ratio = float(w) / float(max(1, h))
    is_dual_row = is_dual_row_override if is_dual_row_override is not None else (aspect_ratio < 2.1)

    raw_text, conf = _infer_single_crop(img_bgr)
    clean_plate_number = "".join(ch for ch in raw_text.upper() if ch.isalnum()).strip()

    # For genuine 2-row plates (square/tall motorcycle or auto-rickshaw plates), also evaluate
    # horizontally joined top+bottom halves and accept if it yields a cleaner, fuller registration.
    if is_dual_row and h >= 24 and w >= 24:
        mid_y = h // 2
        top_half = img_bgr[0:min(h, mid_y + max(2, h // 12)), :]
        bot_half = img_bgr[max(0, mid_y - max(2, h // 12)):h, :]
        if top_half.size > 0 and bot_half.size > 0:
            th, tw = top_half.shape[:2]
            bh, bw = bot_half.shape[:2]
            target_h = max(th, bh, 24)
            top_r = cv2.resize(top_half, (max(1, int(tw * target_h / max(1, th))), target_h), interpolation=cv2.INTER_CUBIC)
            bot_r = cv2.resize(bot_half, (max(1, int(bw * target_h / max(1, bh))), target_h), interpolation=cv2.INTER_CUBIC)
            spacer = np.zeros((target_h, 8, 3), dtype=np.uint8)
            stitched = np.hstack([top_r, spacer, bot_r])
            s_text, s_conf = _infer_single_crop(stitched)
            s_clean = "".join(ch for ch in s_text.upper() if ch.isalnum()).strip()
            if (
                len(s_clean) >= 7
                and (
                    len(clean_plate_number) < 7
                    or (len(s_clean) > len(clean_plate_number) and s_conf >= 0.72)
                    or (len(s_clean) == len(clean_plate_number) and s_conf > conf + 0.08)
                )
            ):
                clean_plate_number = s_clean
                conf = s_conf

    base_c = round(float(conf) * 100.0, 1)
    char_confs = [base_c] * len(clean_plate_number) if (clean_plate_number and conf > 0) else None
    latency_ms = round((time.perf_counter() - start_t) * 1000.0, 2)
    return {
        "text": clean_plate_number,
        "confidence": round(float(conf) * 100.0, 2),
        "is_dual_row": is_dual_row,
        "char_confidences": char_confs,
        "latency_ms": latency_ms,
    }


def resize_for_rec(img_bgr, target_shape=IMAGE_SHAPE):
    _, h, w = target_shape
    img_h, img_w = img_bgr.shape[:2]
    ratio = h / float(max(1, img_h))
    new_w = min(int(img_w * ratio), w)
    resized = cv2.resize(img_bgr, (new_w, h), interpolation=cv2.INTER_CUBIC)
    if new_w < w:
        padded = np.zeros((h, w, 3), dtype=np.uint8)
        padded[:, :new_w, :] = resized
        resized = padded
    return resized


def preprocess_image(img_bgr):
    img = resize_for_rec(img_bgr)
    img = img.astype(np.float32) / 255.0
    img = (img - 0.5) / 0.5
    return img.transpose((2, 0, 1))


def decode_image_base64(b64_str: str) -> Optional[np.ndarray]:
    clean = b64_str.split(",")[-1]
    raw = base64.b64decode(clean)
    nparr = np.frombuffer(raw, np.uint8)
    return cv2.imdecode(nparr, cv2.IMREAD_COLOR)


class OCRRequest(BaseModel):
    image_base64: Optional[str] = None
    is_dual_row: Optional[bool] = None


class OCRResponse(BaseModel):
    status: str
    text: str
    confidence: float
    is_dual_row: bool
    char_confidences: Optional[List[float]] = None
    latency_ms: float


@app.get("/health")
def health():
    return {
        "status": "ok",
        "service": "awiros-anpr-ocr",
        "model": "Awiros/anpr-ocr",
        "device": device,
        "engine": "PaddlePaddle PP-OCRv5 SVTR_HGNet",
    }


@app.post("/ocr/read-plate", response_model=OCRResponse)
async def read_plate(req: OCRRequest):
    if not req.image_base64:
        raise HTTPException(status_code=400, detail="Missing image_base64")

    img_bgr = decode_image_base64(req.image_base64)
    if img_bgr is None or img_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Could not decode image")

    res = await asyncio.to_thread(_run_ocr_sync, img_bgr, req.is_dual_row)
    return OCRResponse(
        status="ok",
        text=res["text"],
        confidence=res["confidence"],
        is_dual_row=res["is_dual_row"],
        char_confidences=res["char_confidences"],
        latency_ms=res["latency_ms"],
    )


@app.post("/ocr/upload")
async def ocr_upload(file: UploadFile = File(...)):
    contents = await file.read()
    nparr = np.frombuffer(contents, np.uint8)
    img_bgr = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if img_bgr is None or img_bgr.size == 0:
        raise HTTPException(status_code=400, detail="Could not decode uploaded file")

    res = await asyncio.to_thread(_run_ocr_sync, img_bgr, None)
    return {
        "status": "ok",
        "text": res["text"],
        "confidence": res["confidence"],
        "is_dual_row": res["is_dual_row"],
        "char_confidences": res["char_confidences"] or [],
        "latency_ms": res["latency_ms"],
        "filename": file.filename,
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8001, log_level="info")

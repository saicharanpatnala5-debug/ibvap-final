import os
import pytest


@pytest.fixture(scope="session", autouse=True)
def isolate_ai_service_test_environment(tmp_path_factory):
    """
    Prevent AI-Service unit/integration tests from writing into dev storage
    or posting analysis_runs into the live dev Core Service (port 8080 / ibvap DB).
    """
    isolated_uploads = str(tmp_path_factory.mktemp("ai_test_uploads"))
    isolated_cache = str(tmp_path_factory.mktemp("ai_test_cache"))
    isolated_core_url = os.getenv("IBVAP_TEST_CORE_URL", "http://127.0.0.1:18999")

    os.environ["IBVAP_UPLOAD_DIR"] = isolated_uploads
    os.environ["IBVAP_VIDEO_CACHE_DIR"] = isolated_cache
    os.environ["CORE_SERVICE_URL"] = isolated_core_url

    from app.config import settings
    import app.services.video_jobs as vj
    import app.main as app_main

    prev_core = settings.CORE_SERVICE_URL
    prev_upload = vj.UPLOAD_DIR
    prev_cache = vj.VIDEO_CACHE_DIR
    prev_main_upload = getattr(app_main, "UPLOAD_DIR", None)

    settings.CORE_SERVICE_URL = isolated_core_url
    vj.UPLOAD_DIR = isolated_uploads
    vj.VIDEO_CACHE_DIR = isolated_cache
    app_main.UPLOAD_DIR = isolated_uploads
    os.makedirs(isolated_uploads, exist_ok=True)
    os.makedirs(isolated_cache, exist_ok=True)

    print(
        f"\n[AI Pytest Isolation] CORE_SERVICE_URL={settings.CORE_SERVICE_URL} | "
        f"UPLOAD_DIR={vj.UPLOAD_DIR} | VIDEO_CACHE_DIR={vj.VIDEO_CACHE_DIR}"
    )

    yield

    settings.CORE_SERVICE_URL = prev_core
    vj.UPLOAD_DIR = prev_upload
    vj.VIDEO_CACHE_DIR = prev_cache
    if prev_main_upload is not None:
        app_main.UPLOAD_DIR = prev_main_upload

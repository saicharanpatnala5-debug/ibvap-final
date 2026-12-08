package com.ibvap.core.service;

import com.ibvap.core.model.Camera;

import java.util.Locale;

/**
 * Classifies persisted camera provenance using source provenance and synthetic test-fixture
 * creation evidence (never by generic display names such as "Camera 1" or "Checkpoint Alpha").
 */
public final class CameraProvenanceClassifier {

    private CameraProvenanceClassifier() {
    }

    public static String inferSourceOrigin(Camera cam) {
        if (cam == null) return "UNKNOWN";
        if (cam.getSourceOrigin() != null && !cam.getSourceOrigin().trim().isEmpty()) {
            return cam.getSourceOrigin().trim().toUpperCase(Locale.ROOT);
        }
        String streamUrl = cam.getStreamUrl() != null ? cam.getStreamUrl().trim().toLowerCase(Locale.ROOT) : "";
        if (isSyntheticTestFixture(cam)) {
            return streamUrl.startsWith("/demo-samples/") ? "DEMO_PRESET" : "INTEGRATION_TEST";
        }
        if (streamUrl.startsWith("blob:")) {
            return "BROWSER_BLOB_LEGACY";
        }
        if (streamUrl.contains("/api/vision/media/")) {
            return "UPLOAD_MEDIA";
        }
        if (streamUrl.startsWith("rtsp://") || streamUrl.startsWith("http://") || streamUrl.startsWith("https://")) {
            return "LIVE_STREAM";
        }
        String loc = cam.getLocation() != null ? cam.getLocation().trim().toLowerCase(Locale.ROOT) : "";
        if ("file".equals(loc) || loc.matches(".*\\.(mp4|webm|mov|avi|mkv)$")) {
            return "UPLOAD_MEDIA";
        }
        return "UNKNOWN";
    }

    public static boolean isSyntheticTestFixture(Camera cam) {
        if (cam == null) return false;
        if (cam.isTestFixture()) return true;

        String origin = cam.getSourceOrigin() != null ? cam.getSourceOrigin().trim().toUpperCase(Locale.ROOT) : "";
        if ("INTEGRATION_TEST".equals(origin) || "DEMO_PRESET".equals(origin)) {
            return true;
        }

        String id = cam.getId() != null ? cam.getId().trim().toLowerCase(Locale.ROOT) : "";
        String streamUrl = cam.getStreamUrl() != null ? cam.getStreamUrl().trim().toLowerCase(Locale.ROOT) : "";

        // Never classify a feed solely from its camera name; require integration/test ID namespace
        // paired with a synthetic fixture endpoint or synthetic path.
        boolean syntheticTestIdNamespace = id.startsWith("cam-pg-")
                || id.startsWith("cam-pytest-")
                || id.startsWith("cam-err-")
                || id.startsWith("cam-incomplete-")
                || id.startsWith("cam-demo-");

        boolean syntheticStreamSignature = streamUrl.equals("rtsp://localhost:8554/live/checkpoint")
                || streamUrl.startsWith("/demo-samples/");

        return syntheticTestIdNamespace && syntheticStreamSignature;
    }

    public static Camera enrich(Camera cam) {
        if (cam == null) return null;
        boolean isFixture = isSyntheticTestFixture(cam);
        cam.setTestFixture(isFixture);
        cam.setSourceOrigin(inferSourceOrigin(cam));
        return cam;
    }
}

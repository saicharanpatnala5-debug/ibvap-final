package com.ibvap.core;

import com.ibvap.core.migration.CameraLifecycleMigration;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class CameraFixtureAndArchiveTest {

    @Autowired
    private TestRestTemplate restTemplate;

    @Autowired
    private JdbcTemplate jdbcTemplate;

    @Autowired
    private CameraLifecycleMigration cameraLifecycleMigration;

    @Test
    @SuppressWarnings("unchecked")
    void legacyNullLifecycleFlagsRemainReadableInGetAllAndNormalizeViaMigration() {
        String legacyCamId = "cam-legacy-null-001";
        try {
            jdbcTemplate.update(
                    "INSERT INTO cameras (id, name, location, stream_url, status, fps, resolution, is_test_fixture, archived, source_origin) " +
                            "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
                    legacyCamId,
                    "Camera 1",
                    "legacy.mp4",
                    "blob:http://localhost:3000/expired-uuid",
                    "ONLINE",
                    30.0,
                    "1920x1080"
            );

            // Even before migration backfills NULLs, JPA/API must read the legacy row without failing into []
            ResponseEntity<List> listBefore = restTemplate.getForEntity("/api/cameras", List.class);
            assertEquals(HttpStatus.OK, listBefore.getStatusCode());
            assertNotNull(listBefore.getBody());
            Map<String, Object> matchedBefore = ((List<Map<String, Object>>) listBefore.getBody()).stream()
                    .filter(c -> legacyCamId.equals(c.get("id")))
                    .findFirst()
                    .orElse(null);
            assertNotNull(matchedBefore, "Legacy camera row with NULL boolean flags must not vanish from /api/cameras");
            assertEquals(Boolean.FALSE, matchedBefore.get("isTestFixture"));
            assertEquals(Boolean.FALSE, matchedBefore.get("archived"));
            assertEquals("BROWSER_BLOB_LEGACY", matchedBefore.get("sourceOrigin"));

            // Re-running migration normalization (V1_4) clears NULLs to FALSE cleanly
            jdbcTemplate.update("DELETE FROM schema_migrations WHERE version = ?", CameraLifecycleMigration.NORMALIZE_VERSION);
            assertTrue(cameraLifecycleMigration.executeMigration());

            Map<String, Object> dbRow = jdbcTemplate.queryForMap(
                    "SELECT is_test_fixture, archived FROM cameras WHERE id = ?",
                    legacyCamId
            );
            assertEquals(Boolean.FALSE, dbRow.get("is_test_fixture"));
            assertEquals(Boolean.FALSE, dbRow.get("archived"));
        } finally {
            try { restTemplate.delete("/api/cameras/" + legacyCamId); } catch (Exception ignored) {}
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void syntheticTestFixtureClassifiedWithoutMisclassifyingGenericNamesAndArchivePreservesHistory() {
        String fxCamId = "cam-pg-fx001";
        String realCamId = "cam-real-001";
        try {
            // 1. Synthetic integration fixture signature (cam-pg-* + localhost dummy RTSP)
            ResponseEntity<Map> fxRes = restTemplate.postForEntity("/api/cameras", Map.of(
                    "id", fxCamId,
                    "name", "Checkpoint Alpha",
                    "location", "North Gate",
                    "streamUrl", "rtsp://localhost:8554/live/checkpoint",
                    "status", "ONLINE",
                    "fps", 30
            ), Map.class);
            assertEquals(HttpStatus.OK, fxRes.getStatusCode());
            assertEquals(Boolean.TRUE, fxRes.getBody().get("isTestFixture"),
                    "Synthetic cam-pg-* fixture must be classified as isTestFixture=true");

            // 2. Genuine user camera with generic name "Checkpoint Alpha" and valid media URL must NOT be fixture
            ResponseEntity<Map> realRes = restTemplate.postForEntity("/api/cameras", Map.of(
                    "id", realCamId,
                    "name", "Checkpoint Alpha",
                    "location", "street.mp4",
                    "streamUrl", "/api/vision/media/a1b2c3d4e5f60718.mp4",
                    "status", "ONLINE",
                    "fps", 30
            ), Map.class);
            assertEquals(HttpStatus.OK, realRes.getStatusCode());
            assertNotEquals(Boolean.TRUE, realRes.getBody().get("isTestFixture"),
                    "Genuine camera named 'Checkpoint Alpha' with real media must NOT be treated as test fixture");

            // 3. Archive from active workspace without deleting camera or vehicle records
            restTemplate.postForEntity("/api/vehicles", Map.of(
                    "plateNumber", "KA01MW4498",
                    "confidence", 0.99,
                    "cameraId", realCamId,
                    "cameraName", "Checkpoint Alpha",
                    "vehicleType", "car",
                    "trackId", 11
            ), Map.class);

            ResponseEntity<Map> archRes = restTemplate.postForEntity(
                    "/api/cameras/" + realCamId + "/archive",
                    new HttpEntity<>(Map.of("archived", true)),
                    Map.class
            );
            assertEquals(HttpStatus.OK, archRes.getStatusCode());
            assertEquals(Boolean.TRUE, archRes.getBody().get("archived"));

            // Camera row and historical vehicles still remain intact
            ResponseEntity<Map> stillThere = restTemplate.getForEntity("/api/cameras/" + realCamId, Map.class);
            assertEquals(HttpStatus.OK, stillThere.getStatusCode());
            ResponseEntity<List> vehicles = restTemplate.getForEntity("/api/vehicles?cameraId=" + realCamId, List.class);
            assertEquals(HttpStatus.OK, vehicles.getStatusCode());
            assertNotNull(vehicles.getBody());
            assertFalse(vehicles.getBody().isEmpty(), "Archiving a camera must preserve vehicle records");
        } finally {
            try { restTemplate.delete("/api/cameras/" + fxCamId); } catch (Exception ignored) {}
            try { restTemplate.delete("/api/cameras/" + realCamId); } catch (Exception ignored) {}
        }
    }
}

package com.ibvap.core;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.*;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
public class ApiContractAndAnalysisPersistenceTest {

    @Autowired
    private TestRestTemplate restTemplate;

    @Test
    void testVehicleRecordsRoutesAndAnalysisIdFiltering() {
        String camA = "cam-contract-a";
        String camB = "cam-contract-b";
        String runA = "run-contract-a";
        String runB = "run-contract-b";

        Map<String, Object> recordA = Map.of(
                "plateNumber", "TN55CZ5446",
                "confidence", 0.99,
                "cameraId", camA,
                "cameraName", "Contract Cam A",
                "vehicleType", "car",
                "color", "silver",
                "timestampInSource", 12.5,
                "trackId", 7,
                "analysisId", runA
        );
        ResponseEntity<Map> postA = restTemplate.postForEntity("/api/vehicles/records", recordA, Map.class);
        assertTrue(postA.getStatusCode().is2xxSuccessful(),
                "POST /api/vehicles/records should succeed, got: " + postA.getStatusCode());
        assertEquals(runA, postA.getBody().get("analysisId"));

        Map<String, Object> recordB = Map.of(
                "plateNumber", "KA01MW4498",
                "confidence", 0.98,
                "cameraId", camB,
                "cameraName", "Contract Cam B",
                "vehicleType", "car",
                "color", "yellow",
                "timestampInSource", 8.0,
                "trackId", 11,
                "analysisId", runB
        );
        ResponseEntity<Map> postB = restTemplate.postForEntity("/api/vehicles", recordB, Map.class);
        assertTrue(postB.getStatusCode().is2xxSuccessful(),
                "POST /api/vehicles should succeed, got: " + postB.getStatusCode());

        ResponseEntity<List<Map<String, Object>>> allRecords = restTemplate.exchange(
                "/api/vehicles/records?cameraId=" + camA,
                HttpMethod.GET,
                null,
                new ParameterizedTypeReference<>() {}
        );
        assertTrue(allRecords.getStatusCode().is2xxSuccessful(),
                "GET /api/vehicles/records should succeed, got: " + allRecords.getStatusCode());
        assertNotNull(allRecords.getBody());
        assertFalse(allRecords.getBody().isEmpty(), "Filtered records by cameraId should return recordA");
        assertTrue(allRecords.getBody().stream().allMatch(r -> camA.equals(r.get("cameraId"))),
                "Filtering by cameraId must only return records for that camera");

        ResponseEntity<List<Map<String, Object>>> byAnalysis = restTemplate.exchange(
                "/api/vehicles?analysisId=" + runB,
                HttpMethod.GET,
                null,
                new ParameterizedTypeReference<>() {}
        );
        assertTrue(byAnalysis.getStatusCode().is2xxSuccessful());
        assertNotNull(byAnalysis.getBody());
        assertEquals(1, byAnalysis.getBody().size());
        assertEquals("KA01MW4498", byAnalysis.getBody().get(0).get("plateNumber"));
    }

    @Test
    void testCameraPersistenceAndAlertLifecycleRoutes() {
        String camId = "cam-upload-persist-1";
        Map<String, Object> camPayload = Map.of(
                "id", camId,
                "name", "Street Clip Upload",
                "location", "whatsapp_video_2026_09_09_842pm.mp4",
                "streamUrl", "blob:http://localhost:3000/test-clip",
                "status", "ONLINE",
                "fps", 30.0,
                "resolution", "1920x1080"
        );
        ResponseEntity<Map> createdCam = restTemplate.postForEntity("/api/cameras", camPayload, Map.class);
        assertTrue(createdCam.getStatusCode().is2xxSuccessful(), "POST /api/cameras must succeed");

        ResponseEntity<Map> fetchedCam = restTemplate.getForEntity("/api/cameras/" + camId, Map.class);
        assertEquals(HttpStatus.OK, fetchedCam.getStatusCode());
        assertEquals("Street Clip Upload", fetchedCam.getBody().get("name"));

        Map<String, Object> alertPayload = Map.of(
                "id", "alert-contract-1",
                "cameraId", camId,
                "cameraName", "Street Clip Upload",
                "severity", "HIGH",
                "type", "ZONE_BREACH",
                "description", "Zone intrusion detected"
        );
        ResponseEntity<Map> createdAlert = restTemplate.postForEntity("/api/alerts", alertPayload, Map.class);
        assertTrue(createdAlert.getStatusCode().is2xxSuccessful());

        ResponseEntity<Map> ackRes = restTemplate.exchange(
                "/api/alerts/alert-contract-1/acknowledge",
                HttpMethod.PUT,
                HttpEntity.EMPTY,
                Map.class
        );
        assertEquals(HttpStatus.OK, ackRes.getStatusCode());
        assertEquals("ACKNOWLEDGED", ackRes.getBody().get("status"));

        ResponseEntity<Map> escRes = restTemplate.postForEntity(
                "/api/alerts/alert-contract-1/escalate",
                HttpEntity.EMPTY,
                Map.class
        );
        assertEquals(HttpStatus.OK, escRes.getStatusCode(),
                "POST /api/alerts/{id}/escalate must be supported");
        assertEquals("ESCALATED", escRes.getBody().get("status"));

        ResponseEntity<Map> closeRes = restTemplate.exchange(
                "/api/alerts/alert-contract-1/resolve",
                HttpMethod.PUT,
                HttpEntity.EMPTY,
                Map.class
        );
        assertEquals(HttpStatus.OK, closeRes.getStatusCode());
        assertEquals("RESOLVED", closeRes.getBody().get("status"));
    }

    @Test
    void testAnalysisRunLifecycleAndDeduplication() {
        String camId = "cam-analysis-run-1";
        String clipHash = "e96e39cf0232569e";
        String pipelineVersion = "v1-yolo-anpr";

        Map<String, Object> incompleteRun = Map.of(
                "analysisId", "run-test-1",
                "cameraId", camId,
                "clipHash", clipHash,
                "pipelineVersion", pipelineVersion,
                "status", "INCOMPLETE",
                "totalVehicles", 0,
                "totalPedestrians", 0
        );

        ResponseEntity<Map> createRes = restTemplate.postForEntity("/api/analyses", incompleteRun, Map.class);
        assertTrue(createRes.getStatusCode().is2xxSuccessful(),
                "POST /api/analyses should create run, got: " + createRes.getStatusCode());
        assertEquals("INCOMPLETE", createRes.getBody().get("status"));

        // Duplicate submission with same (cameraId, clipHash, pipelineVersion) updates instead of duplicating
        Map<String, Object> completedRun = Map.ofEntries(
                Map.entry("analysisId", "run-test-1-updated"),
                Map.entry("cameraId", camId),
                Map.entry("clipHash", clipHash),
                Map.entry("pipelineVersion", pipelineVersion),
                Map.entry("status", "COMPLETED"),
                Map.entry("totalVehicles", 32),
                Map.entry("totalPedestrians", 5),
                Map.entry("movingCount", 22),
                Map.entry("stationaryCount", 15),
                Map.entry("classBreakdown", Map.of("car", 25, "two_wheeler", 6, "auto-rickshaw", 1, "pedestrian", 5)),
                Map.entry("plateObservations", List.of(
                        Map.of("plate", "TN55CZ5446", "confidence", 100.0, "trackId", 3),
                        Map.of("plate", "KA01MW4498", "confidence", 99.8, "trackId", 24)
                )),
                Map.entry("eventSummary", Map.of("totalEvents", 1)),
                Map.entry("zoneSummary", Map.of("zonesCount", 1)),
                Map.entry("timingMetrics", Map.of("durationSec", 17.87, "totalFrames", 90))
        );

        ResponseEntity<Map> completeRes = restTemplate.postForEntity("/api/analyses", completedRun, Map.class);
        assertTrue(completeRes.getStatusCode().is2xxSuccessful());
        assertEquals("COMPLETED", completeRes.getBody().get("status"));
        assertEquals(32, completeRes.getBody().get("totalVehicles"));

        String canonicalId = (String) completeRes.getBody().get("analysisId");
        ResponseEntity<Map> fetched = restTemplate.getForEntity("/api/analyses/" + canonicalId, Map.class);
        assertEquals(HttpStatus.OK, fetched.getStatusCode());
        assertEquals("COMPLETED", fetched.getBody().get("status"));
        assertEquals(32, fetched.getBody().get("totalVehicles"));

        ResponseEntity<List<Map<String, Object>>> byCam = restTemplate.exchange(
                "/api/analyses/by-camera/" + camId,
                HttpMethod.GET,
                null,
                new ParameterizedTypeReference<>() {}
        );
        assertEquals(HttpStatus.OK, byCam.getStatusCode());
        assertNotNull(byCam.getBody());
        assertEquals(1, byCam.getBody().size(), "Duplicate (cameraId, clipHash, pipelineVersion) must NOT duplicate rows");
    }

    @Test
    void testQueuedRunningStatusesAndCameraDeleteArchivesHistory() {
        String camCompleted = "cam-del-history-1";
        String camRunning = "cam-del-active-1";

        restTemplate.postForEntity("/api/cameras", Map.of(
                "id", camCompleted,
                "name", "Completed History Cam",
                "location", "clip_a.mp4",
                "streamUrl", "/api/vision/media/1111222233334444.mp4",
                "status", "ONLINE",
                "fps", 60.0
        ), Map.class);

        restTemplate.postForEntity("/api/analyses", Map.of(
                "analysisId", "run-del-hist-1",
                "cameraId", camCompleted,
                "clipHash", "1111222233334444",
                "pipelineVersion", "v1-yolo-anpr",
                "status", "QUEUED",
                "totalVehicles", 0,
                "totalPedestrians", 0
        ), Map.class);

        ResponseEntity<Map> runningRes = restTemplate.postForEntity("/api/analyses", Map.of(
                "analysisId", "run-del-hist-1",
                "cameraId", camCompleted,
                "clipHash", "1111222233334444",
                "pipelineVersion", "v1-yolo-anpr",
                "status", "RUNNING",
                "totalVehicles", 0,
                "totalPedestrians", 0
        ), Map.class);
        assertEquals("RUNNING", runningRes.getBody().get("status"));

        restTemplate.postForEntity("/api/analyses", Map.of(
                "analysisId", "run-del-hist-1",
                "cameraId", camCompleted,
                "clipHash", "1111222233334444",
                "pipelineVersion", "v1-yolo-anpr",
                "status", "COMPLETED",
                "totalVehicles", 14,
                "totalPedestrians", 2
        ), Map.class);

        // Stale RUNNING update must NOT downgrade a COMPLETED run
        ResponseEntity<Map> afterStale = restTemplate.postForEntity("/api/analyses", Map.of(
                "analysisId", "run-del-hist-1",
                "cameraId", camCompleted,
                "clipHash", "1111222233334444",
                "pipelineVersion", "v1-yolo-anpr",
                "status", "RUNNING",
                "totalVehicles", 0,
                "totalPedestrians", 0
        ), Map.class);
        assertEquals("COMPLETED", afterStale.getBody().get("status"));
        assertEquals(14, afterStale.getBody().get("totalVehicles"));

        // Deleting camera with completed run preserves run and archives it
        restTemplate.delete("/api/cameras/" + camCompleted);
        ResponseEntity<Map> archivedFetch = restTemplate.getForEntity("/api/analyses/run-del-hist-1", Map.class);
        assertEquals(HttpStatus.OK, archivedFetch.getStatusCode());
        assertEquals("ARCHIVED", archivedFetch.getBody().get("status"));
        assertEquals(14, archivedFetch.getBody().get("totalVehicles"));

        // Deleting camera with still-running job transitions run cleanly to FAILED
        restTemplate.postForEntity("/api/cameras", Map.of(
                "id", camRunning,
                "name", "Active Running Cam",
                "location", "clip_b.mp4",
                "streamUrl", "/api/vision/media/5555666677778888.mp4",
                "status", "ONLINE",
                "fps", 30.0
        ), Map.class);
        restTemplate.postForEntity("/api/analyses", Map.of(
                "analysisId", "run-del-active-1",
                "cameraId", camRunning,
                "clipHash", "5555666677778888",
                "pipelineVersion", "v1-yolo-anpr",
                "status", "RUNNING",
                "totalVehicles", 0,
                "totalPedestrians", 0
        ), Map.class);
        restTemplate.delete("/api/cameras/" + camRunning);
        ResponseEntity<Map> failedFetch = restTemplate.getForEntity("/api/analyses/run-del-active-1", Map.class);
        assertEquals(HttpStatus.OK, failedFetch.getStatusCode());
        assertEquals("FAILED", failedFetch.getBody().get("status"));
    }
}

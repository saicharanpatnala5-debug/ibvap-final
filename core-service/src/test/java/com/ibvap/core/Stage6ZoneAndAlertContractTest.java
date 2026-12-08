package com.ibvap.core;

import com.ibvap.core.model.AlertIncident;
import com.ibvap.core.model.VirtualZone;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.context.ActiveProfiles;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
class Stage6ZoneAndAlertContractTest {

    @Autowired
    private TestRestTemplate rest;

    @Test
    void persistsFrontendStyleZonesAndEventAlertsAcrossEndpoints() {
        // 1. Frontend sends `points` + `enabled` + `direction` + `alertOnClasses` + `dwellThresholdSec`
        Map<String, Object> zonePayload = Map.of(
                "id", "zone-stage6-poly",
                "cameraId", "cam-stage6",
                "name", "Border Fence Line",
                "type", "line",
                "points", List.of(Map.of("x", 0.2, "y", 0.2), Map.of("x", 0.8, "y", 0.8)),
                "enabled", true,
                "color", "#f59e0b",
                "direction", "left_to_right",
                "alertOnClasses", List.of("pedestrian", "car"),
                "dwellThresholdSec", 12.0
        );

        ResponseEntity<VirtualZone> createdZone = rest.postForEntity("/api/zones", zonePayload, VirtualZone.class);
        assertEquals(HttpStatus.OK, createdZone.getStatusCode());
        assertNotNull(createdZone.getBody());
        assertEquals(2, createdZone.getBody().getPolygon().size());
        assertEquals("left_to_right", createdZone.getBody().getDirection());
        assertTrue(createdZone.getBody().isActive());
        assertEquals(12.0, createdZone.getBody().getDwellThresholdSec());

        // Camera zones endpoint used by AI-Service must return the persisted zone with non-empty polygon/points
        ResponseEntity<VirtualZone[]> camZones = rest.getForEntity("/api/cameras/cam-stage6/zones", VirtualZone[].class);
        assertEquals(HttpStatus.OK, camZones.getStatusCode());
        assertTrue(camZones.getBody() != null && camZones.getBody().length >= 1);
        assertEquals(2, camZones.getBody()[0].getPoints().size());

        // 2. Direct ZoneEvent payload from AI-Service creates a persisted AlertIncident
        Map<String, Object> aiZoneEvent = Map.of(
                "id", "evt-stage6-breach-1",
                "cameraId", "cam-stage6",
                "cameraName", "Sector 6",
                "zoneId", "zone-stage6-poly",
                "zoneName", "Border Fence Line",
                "eventType", "breach",
                "objectId", 44,
                "objectClass", "pedestrian",
                "riskScore", 82,
                "details", "Perimeter line crossed by pedestrian #44"
        );
        ResponseEntity<Map> ingestResp = rest.postForEntity("/internal/events", aiZoneEvent, Map.class);
        assertEquals(HttpStatus.OK, ingestResp.getStatusCode());
        assertEquals(Boolean.TRUE, ingestResp.getBody().get("alertCreated"));

        ResponseEntity<AlertIncident> loadedAlert = rest.getForEntity("/api/alerts/evt-stage6-breach-1", AlertIncident.class);
        assertEquals(HttpStatus.OK, loadedAlert.getStatusCode());
        assertNotNull(loadedAlert.getBody());
        assertEquals("CRITICAL", loadedAlert.getBody().getSeverity());

        ResponseEntity<AlertIncident> acked = rest.exchange(
                "/api/alerts/evt-stage6-breach-1/acknowledge",
                HttpMethod.PUT,
                HttpEntity.EMPTY,
                AlertIncident.class
        );
        assertEquals(HttpStatus.OK, acked.getStatusCode());
        assertEquals("ACKNOWLEDGED", acked.getBody().getStatus());
    }
}

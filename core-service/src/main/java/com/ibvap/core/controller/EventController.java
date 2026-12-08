package com.ibvap.core.controller;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.ibvap.core.model.AlertIncident;
import com.ibvap.core.model.Event;
import com.ibvap.core.model.VehicleRecord;
import com.ibvap.core.service.AlertService;
import com.ibvap.core.service.AuditService;
import com.ibvap.core.service.IncidentService;
import com.ibvap.core.service.VehicleRegistryService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

@RestController
@RequestMapping({"/api/events", "/internal/events"})
public class EventController {
    private final AlertService alertService;
    private final VehicleRegistryService vehicleService;
    private final IncidentService incidentService;
    private final AuditService auditService;
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Autowired(required = false)
    public EventController(AlertService alertService, VehicleRegistryService vehicleService, IncidentService incidentService, AuditService auditService) {
        this.alertService = alertService;
        this.vehicleService = vehicleService;
        this.incidentService = incidentService;
        this.auditService = auditService;
    }

    public EventController(AlertService alertService, VehicleRegistryService vehicleService, AuditService auditService) {
        this(alertService, vehicleService, null, auditService);
    }

    @PostMapping
    public ResponseEntity<Map<String, Object>> ingestEvent(@RequestBody Map<String, Object> eventMap) {
        String cameraId = String.valueOf(eventMap.getOrDefault("cameraId", "sim-cam"));
        String cameraName = String.valueOf(eventMap.getOrDefault("cameraName", cameraId));
        String eventType = String.valueOf(eventMap.getOrDefault("eventType", "TELEMETRY"));
        String evLower = eventType.toLowerCase();

        @SuppressWarnings("unchecked")
        Map<String, Object> entity = (Map<String, Object>) eventMap.get("entity");

        Event event = new Event();
        Object rawId = eventMap.get("id");
        event.setId(rawId != null && !String.valueOf(rawId).isBlank() ? String.valueOf(rawId) : UUID.randomUUID().toString());
        event.setCameraId(cameraId);
        event.setCameraName(cameraName);
        event.setEventType(eventType);
        event.setTimestamp(Instant.now());

        String objClass = "object";
        Long trackId = null;

        if (entity != null) {
            String plate = (String) entity.get("anprPlate");
            if (plate != null && !plate.isBlank()) {
                VehicleRecord obs = new VehicleRecord();
                obs.setPlateNumber(plate);
                obs.setCameraId(cameraId);
                obs.setCameraName(cameraName);
                obs.setConfidence(0.90);
                vehicleService.recordObservation(obs);
            }
            objClass = String.valueOf(entity.getOrDefault("class", "object"));
            Object trackIdObj = entity.get("trackId");
            if (trackIdObj instanceof Number) {
                trackId = ((Number) trackIdObj).longValue();
            }
            try {
                event.setDetailsJson(MAPPER.writeValueAsString(entity));
            } catch (Exception ignored) {}
        } else {
            // Support direct AI-Service ZoneEvent payloads ({ zoneId, zoneName, eventType, objectId, objectClass, riskScore, details })
            if (eventMap.get("objectClass") != null) {
                objClass = String.valueOf(eventMap.get("objectClass"));
            }
            Object objectIdObj = eventMap.get("objectId");
            if (objectIdObj instanceof Number) {
                trackId = ((Number) objectIdObj).longValue();
            }
            try {
                event.setDetailsJson(MAPPER.writeValueAsString(eventMap));
            } catch (Exception ignored) {}
        }

        event.setObjectClass(objClass);
        if (trackId != null) {
            event.setTrackId(trackId);
        }

        boolean shouldTriggerAlert = evLower.contains("breach")
                || evLower.contains("intrusion")
                || evLower.contains("loiter")
                || evLower.equals("entry")
                || evLower.equals("zone_entry")
                || evLower.equals("wrong_direction")
                || evLower.equals("watchlist_plate");

        if (shouldTriggerAlert) {
            Object riskObj = eventMap.get("riskScore");
            double riskScore = riskObj instanceof Number ? ((Number) riskObj).doubleValue() : 75.0;
            String severity = riskScore >= 80 ? "CRITICAL" : (riskScore >= 60 ? "HIGH" : "MEDIUM");
            String desc = eventMap.get("details") != null
                    ? String.valueOf(eventMap.get("details"))
                    : ("Entity " + objClass + " triggered " + eventType + " on " + cameraName);

            AlertIncident alert = new AlertIncident(
                    event.getId(),
                    cameraId,
                    cameraName,
                    severity,
                    eventType.toUpperCase(),
                    desc
            );
            Map<String, Object> meta = new HashMap<>();
            if (eventMap.get("zoneId") != null) meta.put("zoneId", eventMap.get("zoneId"));
            if (eventMap.get("zoneName") != null) meta.put("zoneName", eventMap.get("zoneName"));
            if (trackId != null) meta.put("objectId", trackId);
            meta.put("objectClass", objClass);
            meta.put("riskScore", riskScore);
            alert.setMetadata(meta);
            alertService.createAlert(alert);

            if (incidentService != null) {
                incidentService.fuseEvent(event);
            }
        }

        auditService.log("system", "INGEST_EVENT", "CAMERA", cameraId, Map.of("eventType", eventType, "objectClass", objClass));

        return ResponseEntity.ok(Map.of(
                "status", "ingested",
                "cameraId", cameraId,
                "eventType", eventType,
                "alertCreated", shouldTriggerAlert,
                "timestamp", System.currentTimeMillis()
        ));
    }
}

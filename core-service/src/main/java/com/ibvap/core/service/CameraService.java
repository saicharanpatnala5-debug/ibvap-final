package com.ibvap.core.service;

import com.ibvap.core.model.Camera;
import com.ibvap.core.repository.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

@Service
public class CameraService {
    private static final Logger log = LoggerFactory.getLogger(CameraService.class);
    private final CameraRepository cameraRepository;
    private final VirtualZoneRepository zoneRepository;
    private final AlertIncidentRepository alertRepository;
    private final IncidentRepository incidentRepository;
    private final EventRepository eventRepository;
    private final VehicleRecordRepository vehicleRepository;
    private final AnalysisRunService analysisRunService;
    private final AuditService auditService;
    private final Map<String, Camera> fallbackCameras = new ConcurrentHashMap<>();

    private static final Pattern CLEAN_FILENAME_PATTERN = Pattern.compile(
            "^(?:WhatsApp\\s+Video\\s+|VID_|VIDEO_|Recording_|Camera_)?(\\d{4}[-_\\.]?\\d{2}[-_\\.]?\\d{2}.*)",
            Pattern.CASE_INSENSITIVE
    );

    @Autowired(required = false)
    public CameraService(CameraRepository cameraRepository,
                         VirtualZoneRepository zoneRepository,
                         AlertIncidentRepository alertRepository,
                         IncidentRepository incidentRepository,
                         EventRepository eventRepository,
                         VehicleRecordRepository vehicleRepository,
                         AnalysisRunService analysisRunService,
                         AuditService auditService) {
        this.cameraRepository = cameraRepository;
        this.zoneRepository = zoneRepository;
        this.alertRepository = alertRepository;
        this.incidentRepository = incidentRepository;
        this.eventRepository = eventRepository;
        this.vehicleRepository = vehicleRepository;
        this.analysisRunService = analysisRunService;
        this.auditService = auditService;
    }

    public CameraService(CameraRepository cameraRepository,
                         VirtualZoneRepository zoneRepository,
                         AlertIncidentRepository alertRepository,
                         IncidentRepository incidentRepository,
                         EventRepository eventRepository,
                         VehicleRecordRepository vehicleRepository,
                         AuditService auditService) {
        this(cameraRepository, zoneRepository, alertRepository, incidentRepository, eventRepository, vehicleRepository, null, auditService);
    }

    public CameraService(CameraRepository cameraRepository, AuditService auditService) {
        this(cameraRepository, null, null, null, null, null, null, auditService);
    }

    public CameraService(AuditService auditService) {
        this(null, null, null, null, null, null, null, auditService);
    }

    public static String cleanCameraName(String rawName, int index) {
        if (rawName == null || rawName.trim().isEmpty()) {
            return "Camera " + (index > 0 ? index : 1);
        }
        String cleaned = rawName.replaceAll("\\.[a-zA-Z0-9]+$", ""); // remove extension
        cleaned = cleaned.replaceAll("[_\\-]+", " ").trim();
        cleaned = cleaned.replaceAll("(?i)^WhatsApp Video\\s*", "CCTV Feed ");
        if (cleaned.trim().isEmpty()) {
            return "Camera " + (index > 0 ? index : 1);
        }
        return cleaned;
    }

    public List<Camera> getAll() {
        List<Camera> result;
        if (cameraRepository != null) {
            result = cameraRepository.findAll();
        } else {
            result = new ArrayList<>(fallbackCameras.values());
        }
        result.forEach(CameraProvenanceClassifier::enrich);
        return result;
    }

    public Optional<Camera> getById(String id) {
        if (cameraRepository != null) {
            Optional<Camera> found = cameraRepository.findById(id);
            found.ifPresent(CameraProvenanceClassifier::enrich);
            return found;
        }
        Camera fallback = fallbackCameras.get(id);
        return Optional.ofNullable(CameraProvenanceClassifier.enrich(fallback));
    }

    public Camera addCamera(Camera camera) {
        if (camera.getId() == null || camera.getId().trim().isEmpty()) {
            camera.setId(UUID.randomUUID().toString());
        }
        if (camera.getName() == null || camera.getName().trim().isEmpty()) {
            camera.setName(cleanCameraName(camera.getName(), getAll().size() + 1));
        }
        if (camera.getCreatedAt() == null) {
            camera.setCreatedAt(Instant.now());
        }
        CameraProvenanceClassifier.enrich(camera);

        if (cameraRepository != null) {
            camera = cameraRepository.save(camera);
        } else {
            fallbackCameras.put(camera.getId(), camera);
        }

        auditService.log("operator", "CREATE", "CAMERA", camera.getId(),
                Map.of("name", camera.getName(), "location", camera.getLocation() != null ? camera.getLocation() : ""));
        return camera;
    }

    public Optional<Camera> updateCamera(String id, Camera updated) {
        Optional<Camera> existingOpt = getById(id);
        if (existingOpt.isEmpty()) {
            return Optional.empty();
        }
        Camera existing = existingOpt.get();
        if (updated.getName() != null) existing.setName(updated.getName());
        if (updated.getLocation() != null) existing.setLocation(updated.getLocation());
        if (updated.getStreamUrl() != null) existing.setStreamUrl(updated.getStreamUrl());
        if (updated.getStatus() != null) existing.setStatus(updated.getStatus());
        if (updated.getFps() > 0) existing.setFps(updated.getFps());
        if (updated.getResolution() != null) existing.setResolution(updated.getResolution());
        if (updated.getSourceOrigin() != null) existing.setSourceOrigin(updated.getSourceOrigin());
        if (updated.isArchived() != existing.isArchived()) existing.setArchived(updated.isArchived());
        if (updated.isTestFixture()) existing.setTestFixture(true);
        CameraProvenanceClassifier.enrich(existing);

        if (cameraRepository != null) {
            existing = cameraRepository.save(existing);
        } else {
            fallbackCameras.put(id, existing);
        }

        auditService.log("operator", "UPDATE", "CAMERA", id, Map.of("name", existing.getName(), "status", existing.getStatus()));
        return Optional.of(existing);
    }

    /**
     * Archives or restores a camera feed in the active workspace without deleting
     * the camera record or any of its historical analysis_runs, vehicle_records, or alerts.
     */
    public Optional<Camera> archiveCamera(String id, boolean archived) {
        Optional<Camera> existingOpt = getById(id);
        if (existingOpt.isEmpty()) {
            return Optional.empty();
        }
        Camera existing = existingOpt.get();
        existing.setArchived(archived);
        CameraProvenanceClassifier.enrich(existing);

        if (cameraRepository != null) {
            existing = cameraRepository.save(existing);
        } else {
            fallbackCameras.put(id, existing);
        }

        auditService.log(
                "operator",
                archived ? "ARCHIVE" : "RESTORE",
                "CAMERA",
                id,
                Map.of("name", existing.getName(), "archived", archived)
        );
        return Optional.of(existing);
    }

    public boolean deleteCamera(String id) {
        Optional<Camera> existing = getById(id);
        if (existing.isPresent()) {
            // Prevent orphaned records: cascade delete associated camera entities
            if (zoneRepository != null) {
                try {
                    zoneRepository.deleteAll(zoneRepository.findByCameraId(id));
                } catch (Exception ignored) {}
            }
            if (alertRepository != null) {
                try {
                    alertRepository.deleteAll(alertRepository.findByCameraId(id));
                } catch (Exception ignored) {}
            }
            if (incidentRepository != null) {
                try {
                    incidentRepository.deleteAll(incidentRepository.findByCameraIdOrderByStartedAtDesc(id));
                } catch (Exception ignored) {}
            }
            if (eventRepository != null) {
                try {
                    eventRepository.deleteAll(eventRepository.findByCameraIdOrderByTimestampDesc(id));
                } catch (Exception ignored) {}
            }
            if (vehicleRepository != null) {
                try {
                    vehicleRepository.deleteAll(vehicleRepository.findByCameraId(id));
                } catch (Exception ignored) {}
            }
            if (analysisRunService != null) {
                try {
                    analysisRunService.handleCameraDeleted(id);
                } catch (Exception ignored) {}
            }

            if (cameraRepository != null) {
                cameraRepository.deleteById(id);
            } else {
                fallbackCameras.remove(id);
            }
            auditService.log("operator", "DELETE", "CAMERA", id, Map.of("name", existing.get().getName()));
            return true;
        }
        return false;
    }

    public void clear() {
        if (cameraRepository != null) {
            cameraRepository.deleteAll();
        }
        fallbackCameras.clear();
    }
}

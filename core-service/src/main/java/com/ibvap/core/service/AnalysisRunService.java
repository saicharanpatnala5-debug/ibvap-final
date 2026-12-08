package com.ibvap.core.service;

import com.ibvap.core.model.AnalysisRun;
import com.ibvap.core.repository.AnalysisRunRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.*;

@Service
public class AnalysisRunService {
    private static final String DEFAULT_PIPELINE_VERSION = "v1-yolo-anpr";
    private static final Set<String> VALID_STATUSES = Set.of(
            "QUEUED", "RUNNING", "INCOMPLETE", "COMPLETED", "FAILED", "ARCHIVED"
    );

    private final AnalysisRunRepository repository;
    private final AuditService auditService;

    public AnalysisRunService(AnalysisRunRepository repository, AuditService auditService) {
        this.repository = repository;
        this.auditService = auditService;
    }

    @Transactional
    public AnalysisRun saveOrUpdateRun(AnalysisRun incoming) {
        if (incoming == null || isBlank(incoming.getCameraId()) || isBlank(incoming.getClipHash())) {
            throw new IllegalArgumentException("cameraId and clipHash are required for analysis runs");
        }

        String cameraId = incoming.getCameraId().trim();
        String clipHash = incoming.getClipHash().trim();
        String pipelineVersion = isBlank(incoming.getPipelineVersion())
                ? DEFAULT_PIPELINE_VERSION
                : incoming.getPipelineVersion().trim();

        String requestedStatus = isBlank(incoming.getStatus())
                ? "INCOMPLETE"
                : incoming.getStatus().trim().toUpperCase(Locale.ROOT);
        if (!VALID_STATUSES.contains(requestedStatus)) {
            throw new IllegalArgumentException("Invalid analysis run status: " + requestedStatus);
        }

        Optional<AnalysisRun> existingOpt = repository.findByCameraIdAndClipHashAndPipelineVersion(
                cameraId, clipHash, pipelineVersion
        );

        AnalysisRun target;
        if (existingOpt.isPresent()) {
            target = existingOpt.get();
            // Do not allow stale in-progress writes to downgrade COMPLETED or ARCHIVED runs.
            if (("COMPLETED".equals(target.getStatus()) || "ARCHIVED".equals(target.getStatus()))
                    && ("INCOMPLETE".equals(requestedStatus) || "QUEUED".equals(requestedStatus) || "RUNNING".equals(requestedStatus))) {
                return target;
            }
        } else {
            target = new AnalysisRun();
            target.setAnalysisId(isBlank(incoming.getAnalysisId())
                    ? UUID.randomUUID().toString()
                    : incoming.getAnalysisId().trim());
            target.setCreatedAt(incoming.getCreatedAt() != null ? incoming.getCreatedAt() : Instant.now());
        }

        target.setCameraId(cameraId);
        target.setCameraName(incoming.getCameraName());
        target.setClipHash(clipHash);
        target.setClipName(incoming.getClipName());
        target.setPipelineVersion(pipelineVersion);
        target.setStatus(requestedStatus);

        if ("COMPLETED".equals(requestedStatus)) {
            target.setCompletedAt(incoming.getCompletedAt() != null ? incoming.getCompletedAt() : Instant.now());
        } else {
            target.setCompletedAt(null);
        }

        target.setTotalVehicles(Math.max(0, incoming.getTotalVehicles()));
        target.setTotalPedestrians(Math.max(0, incoming.getTotalPedestrians()));
        target.setMovingCount(Math.max(0, incoming.getMovingCount()));
        target.setStationaryCount(Math.max(0, incoming.getStationaryCount()));
        target.setClassBreakdown(incoming.getClassBreakdown());
        target.setPlateObservations(incoming.getPlateObservations());
        target.setEventSummary(incoming.getEventSummary());
        target.setZoneSummary(incoming.getZoneSummary());
        target.setTimingMetrics(incoming.getTimingMetrics());

        AnalysisRun saved = repository.save(target);
        auditService.log(
                "system",
                "COMPLETED".equals(saved.getStatus()) ? "ANALYSIS_COMPLETED" : "ANALYSIS_UPSERTED",
                "ANALYSIS_RUN",
                saved.getAnalysisId(),
                Map.of(
                        "cameraId", saved.getCameraId(),
                        "clipHash", saved.getClipHash(),
                        "status", saved.getStatus(),
                        "totalVehicles", saved.getTotalVehicles()
                )
        );
        return saved;
    }

    public Optional<AnalysisRun> getById(String analysisId) {
        if (isBlank(analysisId)) return Optional.empty();
        return repository.findById(analysisId.trim());
    }

    public List<AnalysisRun> getByCameraId(String cameraId, boolean completedOnly) {
        if (isBlank(cameraId)) return List.of();
        if (completedOnly) {
            return repository.findByCameraIdAndStatusOrderByCompletedAtDesc(cameraId.trim(), "COMPLETED");
        }
        return repository.findByCameraIdOrderByCreatedAtDesc(cameraId.trim());
    }

    public Optional<AnalysisRun> getLatestCompleted(String cameraId, String clipHash) {
        if (isBlank(cameraId)) return Optional.empty();
        if (!isBlank(clipHash)) {
            return repository.findTopByCameraIdAndClipHashAndStatusOrderByCompletedAtDesc(
                    cameraId.trim(), clipHash.trim(), "COMPLETED"
            );
        }
        return repository.findTopByCameraIdAndStatusOrderByCompletedAtDesc(cameraId.trim(), "COMPLETED");
    }

    public List<AnalysisRun> getAll(String cameraId, String clipHash, String status) {
        return repository.findAllByOrderByCreatedAtDesc().stream()
                .filter(r -> isBlank(cameraId) || cameraId.trim().equals(r.getCameraId()))
                .filter(r -> isBlank(clipHash) || clipHash.trim().equals(r.getClipHash()))
                .filter(r -> isBlank(status) || status.trim().equalsIgnoreCase(r.getStatus()))
                .toList();
    }

    @Transactional
    public void handleCameraDeleted(String cameraId) {
        if (isBlank(cameraId)) return;
        List<AnalysisRun> runs = repository.findByCameraIdOrderByCreatedAtDesc(cameraId.trim());
        Instant now = Instant.now();
        for (AnalysisRun run : runs) {
            String cur = run.getStatus() != null ? run.getStatus().toUpperCase(Locale.ROOT) : "";
            if ("COMPLETED".equals(cur)) {
                run.setStatus("ARCHIVED");
            } else if ("QUEUED".equals(cur) || "RUNNING".equals(cur) || "INCOMPLETE".equals(cur)) {
                run.setStatus("FAILED");
                run.setCompletedAt(now);
            }
        }
        if (!runs.isEmpty()) {
            repository.saveAll(runs);
            auditService.log("operator", "CAMERA_DELETE_LIFECYCLE", "ANALYSIS_RUN", cameraId.trim(),
                    Map.of("runsUpdated", runs.size()));
        }
    }

    @Transactional
    public void clear() {
        repository.deleteAll();
    }

    private static boolean isBlank(String s) {
        return s == null || s.trim().isEmpty();
    }
}

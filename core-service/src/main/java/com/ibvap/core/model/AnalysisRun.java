package com.ibvap.core.model;

import com.ibvap.core.config.JpaConverters;
import jakarta.persistence.*;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

@Entity
@Table(
        name = "analysis_runs",
        uniqueConstraints = @UniqueConstraint(
                name = "uq_analysis_runs_cam_clip_ver",
                columnNames = {"camera_id", "clip_hash", "pipeline_version"}
        )
)
public class AnalysisRun {
    @Id
    @Column(name = "analysis_id", length = 64, nullable = false)
    private String analysisId;

    @Column(name = "camera_id", length = 64, nullable = false)
    private String cameraId;

    @Column(name = "camera_name", length = 255)
    private String cameraName;

    @Column(name = "clip_hash", length = 128, nullable = false)
    private String clipHash;

    @Column(name = "clip_name", length = 255)
    private String clipName;

    @Column(name = "pipeline_version", length = 64, nullable = false)
    private String pipelineVersion = "v1-yolo-anpr";

    @Column(name = "status", length = 32, nullable = false)
    private String status = "INCOMPLETE"; // INCOMPLETE, COMPLETED, FAILED

    @Column(name = "created_at")
    private Instant createdAt;

    @Column(name = "completed_at")
    private Instant completedAt;

    @Column(name = "total_vehicles", nullable = false)
    private int totalVehicles;

    @Column(name = "total_pedestrians", nullable = false)
    private int totalPedestrians;

    @Column(name = "moving_count", nullable = false)
    private int movingCount;

    @Column(name = "stationary_count", nullable = false)
    private int stationaryCount;

    @Convert(converter = JpaConverters.JsonMapConverter.class)
    @Column(name = "class_breakdown_json", columnDefinition = "TEXT")
    private Map<String, Object> classBreakdown = new HashMap<>();

    @Convert(converter = JpaConverters.JsonListMapConverter.class)
    @Column(name = "plate_observations_json", columnDefinition = "TEXT")
    private List<Map<String, Object>> plateObservations = new ArrayList<>();

    @Convert(converter = JpaConverters.JsonMapConverter.class)
    @Column(name = "event_summary_json", columnDefinition = "TEXT")
    private Map<String, Object> eventSummary = new HashMap<>();

    @Convert(converter = JpaConverters.JsonMapConverter.class)
    @Column(name = "zone_summary_json", columnDefinition = "TEXT")
    private Map<String, Object> zoneSummary = new HashMap<>();

    @Convert(converter = JpaConverters.JsonMapConverter.class)
    @Column(name = "timing_metrics_json", columnDefinition = "TEXT")
    private Map<String, Object> timingMetrics = new HashMap<>();

    public AnalysisRun() {
        this.createdAt = Instant.now();
    }

    public String getAnalysisId() { return analysisId; }
    public void setAnalysisId(String analysisId) { this.analysisId = analysisId; }

    public String getCameraId() { return cameraId; }
    public void setCameraId(String cameraId) { this.cameraId = cameraId; }

    public String getCameraName() { return cameraName; }
    public void setCameraName(String cameraName) { this.cameraName = cameraName; }

    public String getClipHash() { return clipHash; }
    public void setClipHash(String clipHash) { this.clipHash = clipHash; }

    public String getClipName() { return clipName; }
    public void setClipName(String clipName) { this.clipName = clipName; }

    public String getPipelineVersion() { return pipelineVersion; }
    public void setPipelineVersion(String pipelineVersion) { this.pipelineVersion = pipelineVersion; }

    public String getStatus() { return status; }
    public void setStatus(String status) { this.status = status; }

    public Instant getCreatedAt() { return createdAt; }
    public void setCreatedAt(Instant createdAt) { this.createdAt = createdAt; }

    public Instant getCompletedAt() { return completedAt; }
    public void setCompletedAt(Instant completedAt) { this.completedAt = completedAt; }

    public int getTotalVehicles() { return totalVehicles; }
    public void setTotalVehicles(int totalVehicles) { this.totalVehicles = totalVehicles; }

    public int getTotalPedestrians() { return totalPedestrians; }
    public void setTotalPedestrians(int totalPedestrians) { this.totalPedestrians = totalPedestrians; }

    public int getMovingCount() { return movingCount; }
    public void setMovingCount(int movingCount) { this.movingCount = movingCount; }

    public int getStationaryCount() { return stationaryCount; }
    public void setStationaryCount(int stationaryCount) { this.stationaryCount = stationaryCount; }

    public Map<String, Object> getClassBreakdown() {
        return classBreakdown != null ? classBreakdown : new HashMap<>();
    }
    public void setClassBreakdown(Map<String, Object> classBreakdown) {
        this.classBreakdown = classBreakdown != null ? classBreakdown : new HashMap<>();
    }

    public List<Map<String, Object>> getPlateObservations() {
        return plateObservations != null ? plateObservations : new ArrayList<>();
    }
    public void setPlateObservations(List<Map<String, Object>> plateObservations) {
        this.plateObservations = plateObservations != null ? plateObservations : new ArrayList<>();
    }

    public Map<String, Object> getEventSummary() {
        return eventSummary != null ? eventSummary : new HashMap<>();
    }
    public void setEventSummary(Map<String, Object> eventSummary) {
        this.eventSummary = eventSummary != null ? eventSummary : new HashMap<>();
    }

    public Map<String, Object> getZoneSummary() {
        return zoneSummary != null ? zoneSummary : new HashMap<>();
    }
    public void setZoneSummary(Map<String, Object> zoneSummary) {
        this.zoneSummary = zoneSummary != null ? zoneSummary : new HashMap<>();
    }

    public Map<String, Object> getTimingMetrics() {
        return timingMetrics != null ? timingMetrics : new HashMap<>();
    }
    public void setTimingMetrics(Map<String, Object> timingMetrics) {
        this.timingMetrics = timingMetrics != null ? timingMetrics : new HashMap<>();
    }
}

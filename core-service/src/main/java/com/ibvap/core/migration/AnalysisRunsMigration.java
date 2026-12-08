package com.ibvap.core.migration;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.core.annotation.Order;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

import java.sql.Timestamp;
import java.time.Instant;

/**
 * Versioned idempotent migration V1_2:
 * Ensures the authoritative analysis_runs schema, unique (camera_id, clip_hash, pipeline_version)
 * index, and vehicle_records.analysis_id linkage column exist without mutating existing rows.
 */
@Component
public class AnalysisRunsMigration {
    private static final Logger log = LoggerFactory.getLogger(AnalysisRunsMigration.class);
    public static final String MIGRATION_VERSION = "V1_2__CreateAnalysisRunsAndVehicleAssoc";
    public static final String MIGRATION_DESCRIPTION =
            "Create analysis_runs table with deduplication key and link vehicle_records.analysis_id";

    private final JdbcTemplate jdbcTemplate;

    public AnalysisRunsMigration(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    @EventListener(ApplicationReadyEvent.class)
    @Order(2)
    @Transactional
    public void runOnStartup() {
        executeMigration();
    }

    @Transactional
    public boolean executeMigration() {
        jdbcTemplate.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (" +
                        "version VARCHAR(64) PRIMARY KEY, " +
                        "description VARCHAR(255) NOT NULL, " +
                        "applied_at TIMESTAMP NOT NULL, " +
                        "records_deleted INT NOT NULL" +
                        ")"
        );

        Integer alreadyApplied = jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = ?",
                Integer.class,
                MIGRATION_VERSION
        );
        if (alreadyApplied != null && alreadyApplied > 0) {
            return false;
        }

        log.info("[Migration] Applying {}", MIGRATION_VERSION);

        jdbcTemplate.execute(
                "CREATE TABLE IF NOT EXISTS analysis_runs (" +
                        "analysis_id VARCHAR(64) PRIMARY KEY, " +
                        "camera_id VARCHAR(64) NOT NULL, " +
                        "camera_name VARCHAR(255), " +
                        "clip_hash VARCHAR(128) NOT NULL, " +
                        "clip_name VARCHAR(255), " +
                        "pipeline_version VARCHAR(64) NOT NULL, " +
                        "status VARCHAR(32) NOT NULL, " +
                        "created_at TIMESTAMP WITH TIME ZONE, " +
                        "completed_at TIMESTAMP WITH TIME ZONE, " +
                        "total_vehicles INT NOT NULL DEFAULT 0, " +
                        "total_pedestrians INT NOT NULL DEFAULT 0, " +
                        "moving_count INT NOT NULL DEFAULT 0, " +
                        "stationary_count INT NOT NULL DEFAULT 0, " +
                        "class_breakdown_json TEXT, " +
                        "plate_observations_json TEXT, " +
                        "event_summary_json TEXT, " +
                        "zone_summary_json TEXT, " +
                        "timing_metrics_json TEXT" +
                        ")"
        );

        jdbcTemplate.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_analysis_runs_cam_clip_ver " +
                        "ON analysis_runs (camera_id, clip_hash, pipeline_version)"
        );

        jdbcTemplate.execute(
                "CREATE INDEX IF NOT EXISTS idx_analysis_runs_camera_status " +
                        "ON analysis_runs (camera_id, status)"
        );

        jdbcTemplate.execute(
                "ALTER TABLE vehicle_records ADD COLUMN IF NOT EXISTS analysis_id VARCHAR(64)"
        );

        jdbcTemplate.execute(
                "CREATE INDEX IF NOT EXISTS idx_vehicle_analysis_id ON vehicle_records (analysis_id)"
        );

        jdbcTemplate.update(
                "INSERT INTO schema_migrations (version, description, applied_at, records_deleted) VALUES (?, ?, ?, ?)",
                MIGRATION_VERSION,
                MIGRATION_DESCRIPTION,
                Timestamp.from(Instant.now()),
                0
        );

        log.info("[Migration] {} applied successfully.", MIGRATION_VERSION);
        return true;
    }
}

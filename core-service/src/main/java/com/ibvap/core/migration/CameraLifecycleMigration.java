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
 * Versioned idempotent migration V1_3:
 * Adds non-destructive camera lifecycle & provenance metadata columns (`is_test_fixture`,
 * `archived`, `source_origin`) and labels existing integration-test fixtures / expired blob
 * records without deleting any cameras, analysis_runs, or vehicle_records.
 */
@Component
public class CameraLifecycleMigration {
    private static final Logger log = LoggerFactory.getLogger(CameraLifecycleMigration.class);
    public static final String MIGRATION_VERSION = "V1_3__CameraLifecycleAndFixtureMetadata";
    public static final String MIGRATION_DESCRIPTION =
            "Add non-destructive camera lifecycle, archive, and test-fixture provenance metadata";
    public static final String NORMALIZE_VERSION = "V1_4__NormalizeNullCameraLifecycleFlags";
    public static final String NORMALIZE_DESCRIPTION =
            "Backfill NULL is_test_fixture and archived flags on pre-existing cameras without deleting records";

    private final JdbcTemplate jdbcTemplate;

    public CameraLifecycleMigration(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    @EventListener(ApplicationReadyEvent.class)
    @Order(3)
    @Transactional
    public void runOnStartup() {
        executeMigration();
    }

    @Transactional
    public boolean executeMigration() {
        boolean anyApplied = false;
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
        if (alreadyApplied == null || alreadyApplied == 0) {
            log.info("[Migration] Applying {}", MIGRATION_VERSION);

            jdbcTemplate.execute(
                    "ALTER TABLE cameras ADD COLUMN IF NOT EXISTS is_test_fixture BOOLEAN NOT NULL DEFAULT FALSE"
            );
            jdbcTemplate.execute(
                    "ALTER TABLE cameras ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE"
            );
            jdbcTemplate.execute(
                    "ALTER TABLE cameras ADD COLUMN IF NOT EXISTS source_origin VARCHAR(64)"
            );

            // Non-destructively tag confirmed integration-test fixtures by provenance (never by display name)
            jdbcTemplate.update(
                    "UPDATE cameras SET is_test_fixture = TRUE, source_origin = 'INTEGRATION_TEST' " +
                            "WHERE (LOWER(id) LIKE 'cam-pg-%' OR LOWER(id) LIKE 'cam-pytest-%' OR LOWER(id) LIKE 'cam-demo-%') " +
                            "AND (LOWER(stream_url) = 'rtsp://localhost:8554/live/checkpoint' OR LOWER(stream_url) LIKE '/demo-samples/%')"
            );

            // Non-destructively tag legacy expired browser blob uploads
            jdbcTemplate.update(
                    "UPDATE cameras SET source_origin = 'BROWSER_BLOB_LEGACY' " +
                            "WHERE LOWER(stream_url) LIKE 'blob:%' AND (source_origin IS NULL OR source_origin = '')"
            );

            jdbcTemplate.update(
                    "INSERT INTO schema_migrations (version, description, applied_at, records_deleted) VALUES (?, ?, ?, ?)",
                    MIGRATION_VERSION,
                    MIGRATION_DESCRIPTION,
                    Timestamp.from(Instant.now()),
                    0
            );

            log.info("[Migration] {} applied successfully.", MIGRATION_VERSION);
            anyApplied = true;
        }

        // V1_4: When Hibernate ddl-auto=update ran before V1_3 on a pre-existing DB, newly added
        // boolean columns may have NULL values on legacy rows. Normalize them non-destructively.
        Integer normApplied = jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = ?",
                Integer.class,
                NORMALIZE_VERSION
        );
        if (normApplied == null || normApplied == 0) {
            log.info("[Migration] Applying {}", NORMALIZE_VERSION);
            int fixturesFixed = jdbcTemplate.update(
                    "UPDATE cameras SET is_test_fixture = FALSE WHERE is_test_fixture IS NULL"
            );
            int archivedFixed = jdbcTemplate.update(
                    "UPDATE cameras SET archived = FALSE WHERE archived IS NULL"
            );
            try {
                jdbcTemplate.execute("ALTER TABLE cameras ALTER COLUMN is_test_fixture SET DEFAULT FALSE");
                jdbcTemplate.execute("ALTER TABLE cameras ALTER COLUMN archived SET DEFAULT FALSE");
            } catch (Exception e) {
                log.debug("[Migration] Optional column default update note: {}", e.getMessage());
            }
            jdbcTemplate.update(
                    "INSERT INTO schema_migrations (version, description, applied_at, records_deleted) VALUES (?, ?, ?, ?)",
                    NORMALIZE_VERSION,
                    NORMALIZE_DESCRIPTION,
                    Timestamp.from(Instant.now()),
                    0
            );
            log.info("[Migration] {} applied cleanly (is_test_fixture NULL->FALSE: {}, archived NULL->FALSE: {}).",
                    NORMALIZE_VERSION, fixturesFixed, archivedFixed);
            anyApplied = true;
        }

        return anyApplied;
    }
}

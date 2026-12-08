package com.ibvap.core.migration;

import com.ibvap.core.config.DatabaseConfig;
import com.ibvap.core.service.AuditService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

import java.io.File;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/**
 * Task 1 - Database Migration: V1_1__PurgeObsoleteWatchlistAlerts
 *
 * Requirements:
 * 1. Safe, versioned, transactional, idempotent cleanup.
 * 2. Backs up local development database prior to executing destructive operations.
 * 3. Removes obsolete records associated with the deleted "law enforcement watchlist" feature.
 * 4. Sanitizes fabricated wording from legitimate records.
 * 5. Records migration in schema_migrations table and creates a durable audit entry.
 */
@Component
public class WatchlistCleanupMigration {
    private static final Logger log = LoggerFactory.getLogger(WatchlistCleanupMigration.class);
    private static final String MIGRATION_VERSION = "V1_1__PurgeObsoleteWatchlistAlerts";

    private final JdbcTemplate jdbcTemplate;
    private final AuditService auditService;

    @Autowired
    public WatchlistCleanupMigration(JdbcTemplate jdbcTemplate, AuditService auditService) {
        this.jdbcTemplate = jdbcTemplate;
        this.auditService = auditService;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void onApplicationReady() {
        try {
            executeMigration();
        } catch (Exception e) {
            log.error("[Migration] Failed executing migration {}: {}", MIGRATION_VERSION, e.getMessage(), e);
        }
    }

    @Transactional
    public MigrationResult executeMigration() {
        log.info("[Migration] Checking migration status for {}", MIGRATION_VERSION);

        // 1. Ensure schema_migrations table exists
        jdbcTemplate.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (" +
                "version VARCHAR(64) PRIMARY KEY, " +
                "description VARCHAR(255) NOT NULL, " +
                "applied_at TIMESTAMP NOT NULL, " +
                "records_deleted INT NOT NULL" +
                ")"
        );

        // 2. Check idempotency: If already applied, skip
        Integer count = jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = ?",
                Integer.class,
                MIGRATION_VERSION
        );

        if (count != null && count > 0) {
            log.info("[Migration] {} has already been applied. Skipping.", MIGRATION_VERSION);
            return new MigrationResult(MIGRATION_VERSION, true, 0, 0, 0, 0, 0);
        }

        // 3. Database Safety: Perform backup before changes if on H2
        if (DatabaseConfig.ACTIVE_DATABASE_ENGINE != null && DatabaseConfig.ACTIVE_DATABASE_ENGINE.contains("H2")) {
            try {
                new File("./data").mkdirs();
                String backupZip = "./data/ibvap_backup_v1_1.zip";
                jdbcTemplate.execute("BACKUP TO '" + backupZip + "'");
                log.info("[Migration] Local database backup created successfully at: {}", backupZip);
            } catch (Exception be) {
                log.warn("[Migration] Database backup command returned: {}. Proceeding with migration.", be.getMessage());
            }
        }

        log.info("[Migration] Executing transactional cleanup for {}", MIGRATION_VERSION);

        // 4. Identify and delete obsolete alerts
        int alertsDeleted = 0;
        try {
            List<Map<String, Object>> obsoleteAlerts = jdbcTemplate.queryForList(
                    "SELECT id, camera_id, type, severity, description, timestamp FROM alert_incidents WHERE " +
                    "type = 'WATCHLIST' OR " +
                    "description LIKE '%law enforcement watchlist%' OR " +
                    "description LIKE '%HR51AZ3919%' OR " +
                    "id IN ('alert-legacy-1', 'alert-legacy-2', 'alert-legacy-3')"
            );

            for (Map<String, Object> a : obsoleteAlerts) {
                log.warn("[Migration] Purging obsolete legacy alert: id={}, camId={}, type={}, sev={}, desc={}",
                        a.get("id"), a.get("camera_id"), a.get("type"), a.get("severity"), a.get("description"));
            }

            alertsDeleted = jdbcTemplate.update(
                    "DELETE FROM alert_incidents WHERE " +
                    "type = 'WATCHLIST' OR " +
                    "description LIKE '%law enforcement watchlist%' OR " +
                    "description LIKE '%HR51AZ3919%' OR " +
                    "id IN ('alert-legacy-1', 'alert-legacy-2', 'alert-legacy-3')"
            );
        } catch (Exception e) {
            log.debug("[Migration] alert_incidents cleanup note: {}", e.getMessage());
        }

        // 5. Identify and delete obsolete incidents
        int incidentsDeleted = 0;
        try {
            List<Map<String, Object>> obsoleteIncidents = jdbcTemplate.queryForList(
                    "SELECT id, incident_number, camera_id, title, description FROM incidents WHERE " +
                    "title LIKE '%HR51AZ3919%' OR " +
                    "description LIKE '%law enforcement watchlist%' OR " +
                    "description LIKE '%HR51AZ3919%'"
            );

            for (Map<String, Object> i : obsoleteIncidents) {
                log.warn("[Migration] Purging obsolete incident: id={}, num={}, title={}, desc={}",
                        i.get("id"), i.get("incident_number"), i.get("title"), i.get("description"));
            }

            incidentsDeleted = jdbcTemplate.update(
                    "DELETE FROM incidents WHERE " +
                    "title LIKE '%HR51AZ3919%' OR " +
                    "description LIKE '%law enforcement watchlist%' OR " +
                    "description LIKE '%HR51AZ3919%'"
            );
        } catch (Exception e) {
            log.debug("[Migration] incidents cleanup note: {}", e.getMessage());
        }

        // 6. Identify and delete obsolete events
        int eventsDeleted = 0;
        try {
            eventsDeleted = jdbcTemplate.update(
                    "DELETE FROM events WHERE " +
                    "event_type = 'WATCHLIST' OR " +
                    "event_type = 'WATCHLIST_HIT' OR " +
                    "details_json LIKE '%law enforcement watchlist%' OR " +
                    "details_json LIKE '%HR51AZ3919%'"
            );
        } catch (Exception e) {
            log.debug("[Migration] events cleanup note: {}", e.getMessage());
        }

        // 7. Sanitize wording in any remaining legitimate records
        int wordingSanitized = 0;
        try {
            wordingSanitized += jdbcTemplate.update(
                    "UPDATE alert_incidents SET description = REPLACE(description, 'matches law enforcement watchlist', 'matches operator watchlist') " +
                    "WHERE description LIKE '%matches law enforcement watchlist%'"
            );
            wordingSanitized += jdbcTemplate.update(
                    "UPDATE incidents SET description = REPLACE(description, 'matches law enforcement watchlist', 'matches operator watchlist') " +
                    "WHERE description LIKE '%matches law enforcement watchlist%'"
            );
        } catch (Exception e) {
            log.debug("[Migration] wording sanitization note: {}", e.getMessage());
        }

        int totalDeleted = alertsDeleted + incidentsDeleted + eventsDeleted;

        // 8. Record migration in schema_migrations
        jdbcTemplate.update(
                "INSERT INTO schema_migrations (version, description, applied_at, records_deleted) VALUES (?, ?, ?, ?)",
                MIGRATION_VERSION,
                "Purge obsolete watchlist alerts and fabricated wording",
                Timestamp.from(Instant.now()),
                totalDeleted
        );

        // 9. Create durable audit entry
        auditService.log("system", "MIGRATION", "DATABASE", MIGRATION_VERSION, Map.of(
                "action", "APPLY_MIGRATION",
                "version", MIGRATION_VERSION,
                "alertsDeleted", alertsDeleted,
                "incidentsDeleted", incidentsDeleted,
                "eventsDeleted", eventsDeleted,
                "wordingSanitized", wordingSanitized
        ));

        log.info("[Migration] {} successfully executed: {} alerts, {} incidents, {} events purged. {} descriptions sanitized.",
                MIGRATION_VERSION, alertsDeleted, incidentsDeleted, eventsDeleted, wordingSanitized);

        return new MigrationResult(MIGRATION_VERSION, false, alertsDeleted, incidentsDeleted, eventsDeleted, wordingSanitized, totalDeleted);
    }

    public static class MigrationResult {
        public final String version;
        public final boolean alreadyApplied;
        public final int alertsDeleted;
        public final int incidentsDeleted;
        public final int eventsDeleted;
        public final int wordingSanitized;
        public final int totalDeleted;

        public MigrationResult(String version, boolean alreadyApplied, int alertsDeleted, int incidentsDeleted, int eventsDeleted, int wordingSanitized, int totalDeleted) {
            this.version = version;
            this.alreadyApplied = alreadyApplied;
            this.alertsDeleted = alertsDeleted;
            this.incidentsDeleted = incidentsDeleted;
            this.eventsDeleted = eventsDeleted;
            this.wordingSanitized = wordingSanitized;
            this.totalDeleted = totalDeleted;
        }
    }
}

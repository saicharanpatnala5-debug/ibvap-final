package com.ibvap.core;

import com.ibvap.core.migration.WatchlistCleanupMigration;
import com.ibvap.core.model.AlertIncident;
import com.ibvap.core.repository.AlertIncidentRepository;
import com.ibvap.core.repository.AuditEntryRepository;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest
public class WatchlistCleanupMigrationTest {

    @Autowired
    private WatchlistCleanupMigration migration;

    @Autowired
    private AlertIncidentRepository alertRepository;

    @Autowired
    private AuditEntryRepository auditRepository;

    @Autowired
    private JdbcTemplate jdbcTemplate;

    @Test
    void testSafeIdempotentMigration() {
        // Reset migrations table for test isolation
        try {
            jdbcTemplate.execute("DELETE FROM schema_migrations WHERE version = 'V1_1__PurgeObsoleteWatchlistAlerts'");
        } catch (Exception ignored) {}

        // 1. Seed obsolete alert with exact legacy wording
        AlertIncident obsoleteAlert = new AlertIncident(
                "alert-legacy-test-1",
                "cam-sector-4",
                "Sector 4 Checkpoint",
                "CRITICAL",
                "WATCHLIST",
                "Security Watchlist Match: HR51AZ3919 — matches law enforcement watchlist"
        );
        alertRepository.save(obsoleteAlert);

        // 2. Seed legitimate security alert that MUST NOT be touched
        AlertIncident legitimateAlert = new AlertIncident(
                "alert-legit-test-1",
                "cam-sector-4",
                "Sector 4 Checkpoint",
                "HIGH",
                "ZONE_BREACH",
                "Perimeter intrusion detected on restricted shoulder"
        );
        alertRepository.save(legitimateAlert);

        // 3. Execute migration
        WatchlistCleanupMigration.MigrationResult result = migration.executeMigration();
        assertFalse(result.alreadyApplied, "First run must execute changes");
        assertTrue(result.alertsDeleted >= 1, "Obsolete alert must be deleted");

        // 4. Verify obsolete alert is GONE
        assertFalse(alertRepository.findById("alert-legacy-test-1").isPresent(), "Obsolete alert must be removed");

        // 5. Verify legitimate alert is PRESERVED
        assertTrue(alertRepository.findById("alert-legit-test-1").isPresent(), "Legitimate alert must be preserved");

        // 6. Verify idempotency on second run
        WatchlistCleanupMigration.MigrationResult secondRun = migration.executeMigration();
        assertTrue(secondRun.alreadyApplied, "Second run must be idempotent (skipped)");
        assertEquals(0, secondRun.totalDeleted, "Zero records deleted on second run");

        // 7. Verify schema_migrations entry
        Integer count = jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = 'V1_1__PurgeObsoleteWatchlistAlerts'",
                Integer.class
        );
        assertNotNull(count);
        assertEquals(1, count, "Migration must be recorded in schema_migrations");

        // Clean up legitimate test alert
        alertRepository.deleteById("alert-legit-test-1");
    }
}

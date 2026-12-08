package com.ibvap.core;

import com.ibvap.core.config.DatabaseConfig;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.sql.Statement;

/**
 * Safety guard ensuring automated database integration tests never connect to,
 * mutate, or clean up the protected development database (jdbc:postgresql://localhost:5432/ibvap).
 */
public final class TestDatabaseGuard {

    private TestDatabaseGuard() {
    }

    public static void assertIsolatedTestDatabase(DataSource dataSource, boolean requirePostgres) {
        try (Connection conn = dataSource.getConnection()) {
            DatabaseMetaData meta = conn.getMetaData();
            String jdbcUrl = meta.getURL();
            String productName = meta.getDatabaseProductName();

            if (DatabaseConfig.isProtectedDevDatabase(jdbcUrl)) {
                throw new IllegalStateException(
                        "SAFETY ABORT: Test attempted to run against protected development database URL: " + jdbcUrl
                );
            }

            String currentDb = null;
            boolean isPg = productName != null && productName.toLowerCase().contains("postgres");
            if (isPg) {
                try (Statement st = conn.createStatement();
                     ResultSet rs = st.executeQuery("SELECT current_database()")) {
                    if (rs.next()) {
                        currentDb = rs.getString(1);
                    }
                }
                if ("ibvap".equalsIgnoreCase(currentDb)) {
                    throw new IllegalStateException(
                            "SAFETY ABORT: PostgreSQL current_database() is protected 'ibvap'. Must run against 'ibvap_test'."
                    );
                }
                if (requirePostgres && !"ibvap_test".equalsIgnoreCase(currentDb)) {
                    throw new IllegalStateException(
                            "SAFETY ABORT: Expected PostgreSQL test database 'ibvap_test', got '" + currentDb + "' (" + jdbcUrl + ")"
                    );
                }
            } else if (requirePostgres) {
                throw new IllegalStateException(
                        "SAFETY ABORT: Expected live PostgreSQL test database 'ibvap_test', got engine='"
                                + productName + "', url='" + jdbcUrl + "'"
                );
            }

            System.out.println(String.format(
                    "[TestDB Isolation] Engine=%s | Database=%s | URL=%s",
                    productName,
                    currentDb != null ? currentDb : "in-memory",
                    jdbcUrl
            ));
        } catch (IllegalStateException ex) {
            throw ex;
        } catch (Exception ex) {
            throw new IllegalStateException("Failed to verify isolated test database: " + ex.getMessage(), ex);
        }
    }
}

package com.ibvap.core;

import com.ibvap.core.config.DatabaseConfig;
import com.ibvap.core.controller.DemoController;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

import javax.sql.DataSource;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class DatabaseIsolationGuardTest {

    @Test
    void detectsProtectedDevDatabaseVsIsolatedTestDatabase() {
        assertTrue(DatabaseConfig.isProtectedDevDatabase("jdbc:postgresql://localhost:5432/ibvap"));
        assertTrue(DatabaseConfig.isProtectedDevDatabase("jdbc:postgresql://postgres:5432/ibvap?sslmode=disable"));
        assertFalse(DatabaseConfig.isProtectedDevDatabase("jdbc:postgresql://localhost:5432/ibvap_test"));
        assertFalse(DatabaseConfig.isProtectedDevDatabase("jdbc:h2:mem:testdb;DB_CLOSE_DELAY=-1;MODE=PostgreSQL"));
    }

    @Test
    void testDatabaseGuardRefusesProtectedDevJdbcUrl() throws Exception {
        DatabaseMetaData meta = (DatabaseMetaData) Proxy.newProxyInstance(
                DatabaseIsolationGuardTest.class.getClassLoader(),
                new Class<?>[]{DatabaseMetaData.class},
                (proxy, method, args) -> {
                    if ("getURL".equals(method.getName())) return "jdbc:postgresql://localhost:5432/ibvap";
                    if ("getDatabaseProductName".equals(method.getName())) return "PostgreSQL";
                    return null;
                }
        );
        Connection conn = (Connection) Proxy.newProxyInstance(
                DatabaseIsolationGuardTest.class.getClassLoader(),
                new Class<?>[]{Connection.class},
                (proxy, method, args) -> {
                    if ("getMetaData".equals(method.getName())) return meta;
                    if ("close".equals(method.getName())) return null;
                    return null;
                }
        );
        DataSource devDs = (DataSource) Proxy.newProxyInstance(
                DatabaseIsolationGuardTest.class.getClassLoader(),
                new Class<?>[]{DataSource.class},
                (proxy, method, args) -> "getConnection".equals(method.getName()) ? conn : null
        );

        IllegalStateException err = assertThrows(
                IllegalStateException.class,
                () -> TestDatabaseGuard.assertIsolatedTestDatabase(devDs, true)
        );
        assertTrue(err.getMessage().contains("SAFETY ABORT"));
    }

    @Test
    void demoControllerRefusesTestCleanupAgainstProtectedDevDatabase() {
        String prevUrl = DatabaseConfig.ACTIVE_DATABASE_URL;
        try {
            DatabaseConfig.ACTIVE_DATABASE_URL = "jdbc:postgresql://localhost:5432/ibvap";
            DemoController controller = new DemoController(null, null, null, null);
            ResponseEntity<Map<String, Object>> res = controller.clearData("true", Map.of("operator", "test"));
            assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
            assertEquals("PROTECTED_DEV_DATABASE", res.getBody().get("error"));
        } finally {
            DatabaseConfig.ACTIVE_DATABASE_URL = prevUrl;
        }
    }
}

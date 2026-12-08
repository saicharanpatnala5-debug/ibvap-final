package com.ibvap.core;

import com.ibvap.core.config.DatabaseConfig;
import com.ibvap.core.controller.HealthController;
import com.ibvap.core.model.Camera;
import com.ibvap.core.service.CameraService;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.util.ReflectionTestUtils;

import javax.sql.DataSource;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class DatabaseAndHealthIntegrityTest {

    @Test
    void databaseConfigRefusesSilentH2FallbackWhenPostgresUnreachable() {
        String prevEngine = DatabaseConfig.ACTIVE_DATABASE_ENGINE;
        String prevUrl = DatabaseConfig.ACTIVE_DATABASE_URL;
        try {
            DatabaseConfig cfg = new DatabaseConfig();
            ReflectionTestUtils.setField(cfg, "configuredUrl", "jdbc:postgresql://127.0.0.1:59999/ibvap");
            ReflectionTestUtils.setField(cfg, "username", "ibvap");
            ReflectionTestUtils.setField(cfg, "password", "ibvap_secret");
            ReflectionTestUtils.setField(cfg, "allowH2Fallback", false);

            IllegalStateException ex = assertThrows(IllegalStateException.class, cfg::dataSource);
            assertTrue(ex.getMessage().contains("silent H2 fallback is disabled"));
            assertEquals("UNAVAILABLE", DatabaseConfig.ACTIVE_DATABASE_ENGINE);
        } finally {
            DatabaseConfig.ACTIVE_DATABASE_ENGINE = prevEngine;
            DatabaseConfig.ACTIVE_DATABASE_URL = prevUrl;
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void healthControllerExecutesRealSqlProbeAndDoesNotFakeSiblingServices() throws Exception {
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[]{ResultSet.class},
                (p, m, a) -> "next".equals(m.getName()) ? true : null
        );
        PreparedStatement ps = (PreparedStatement) Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[]{PreparedStatement.class},
                (p, m, a) -> "executeQuery".equals(m.getName()) ? rs : null
        );
        DatabaseMetaData meta = (DatabaseMetaData) Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[]{DatabaseMetaData.class},
                (p, m, a) -> {
                    if ("getURL".equals(m.getName())) return "jdbc:postgresql://localhost:5432/ibvap_test";
                    if ("getDatabaseProductName".equals(m.getName())) return "PostgreSQL";
                    return null;
                }
        );
        Connection conn = (Connection) Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[]{Connection.class},
                (p, m, a) -> {
                    if ("prepareStatement".equals(m.getName())) return ps;
                    if ("getMetaData".equals(m.getName())) return meta;
                    return null;
                }
        );
        DataSource healthyDs = (DataSource) Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[]{DataSource.class},
                (p, m, a) -> "getConnection".equals(m.getName()) ? conn : null
        );

        CameraService camSvc = mock(CameraService.class);
        Camera c = new Camera();
        c.setId("cam-1");
        c.setName("Gate 1");
        c.setStatus("ONLINE");
        c.setFps(25.0);
        c.setResolution("1280x720");
        when(camSvc.getAll()).thenReturn(List.of(c));

        HealthController controller = new HealthController(camSvc, healthyDs);
        ResponseEntity<Map<String, Object>> okResp = controller.health();
        assertEquals(HttpStatus.OK, okResp.getStatusCode());
        assertEquals("ok", okResp.getBody().get("status"));

        Map<String, Object> services = (Map<String, Object>) okResp.getBody().get("services");
        assertFalse(services.containsKey("ai-service"), "Core health must not fake ai-service status");
        assertFalse(services.containsKey("gateway"), "Core health must not fake gateway status");
        Map<String, Object> dbMap = (Map<String, Object>) services.get("database");
        assertEquals("UP", dbMap.get("status"));
        assertEquals("PostgreSQL", dbMap.get("engine"));

        ResponseEntity<List<Map<String, Object>>> camHealth = controller.cameraHealth();
        assertNull(camHealth.getBody().get(0).get("latencyMs"));
        assertNull(camHealth.getBody().get(0).get("packetLossPercent"));

        DataSource brokenDs = (DataSource) Proxy.newProxyInstance(
                getClass().getClassLoader(),
                new Class<?>[]{DataSource.class},
                (p, m, a) -> {
                    if ("getConnection".equals(m.getName())) {
                        throw new SQLException("Connection refused to postgres:5432");
                    }
                    return null;
                }
        );
        HealthController brokenController = new HealthController(camSvc, brokenDs);
        ResponseEntity<Map<String, Object>> failResp = brokenController.health();
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, failResp.getStatusCode());
        assertEquals("degraded", failResp.getBody().get("status"));
        Map<String, Object> brokenServices = (Map<String, Object>) failResp.getBody().get("services");
        Map<String, Object> brokenDb = (Map<String, Object>) brokenServices.get("database");
        assertEquals("DOWN", brokenDb.get("status"));
        assertTrue(String.valueOf(brokenDb.get("error")).contains("Connection refused"));
    }
}

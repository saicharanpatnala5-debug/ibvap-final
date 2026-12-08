package com.ibvap.core.controller;

import com.ibvap.core.config.DatabaseConfig;
import com.ibvap.core.model.Camera;
import com.ibvap.core.service.CameraService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

@RestController
@RequestMapping("/api")
public class HealthController {
    private final CameraService cameraService;
    private final DataSource dataSource;

    @Autowired
    public HealthController(@Autowired(required = false) CameraService cameraService,
                            @Autowired(required = false) DataSource dataSource) {
        this.cameraService = cameraService;
        this.dataSource = dataSource;
    }

    public HealthController(CameraService cameraService) {
        this(cameraService, null);
    }

    public HealthController() {
        this(null, null);
    }

    @GetMapping("/health")
    public ResponseEntity<Map<String, Object>> health() {
        Map<String, Object> resp = new HashMap<>();
        resp.put("service", "core-service");
        resp.put("version", "1.0.0-submission");
        resp.put("javaVersion", System.getProperty("java.version"));
        resp.put("timestamp", Instant.now().toString());

        boolean dbUp = false;
        String detectedEngine = DatabaseConfig.ACTIVE_DATABASE_ENGINE;
        String detectedUrl = DatabaseConfig.ACTIVE_DATABASE_URL;
        String dbError = null;

        if (dataSource != null) {
            try (Connection conn = dataSource.getConnection();
                 PreparedStatement ps = conn.prepareStatement("SELECT 1");
                 ResultSet rs = ps.executeQuery()) {
                dbUp = rs.next();
                String metaUrl = conn.getMetaData() != null ? conn.getMetaData().getURL() : null;
                String productName = conn.getMetaData() != null ? conn.getMetaData().getDatabaseProductName() : null;
                if (metaUrl != null && !metaUrl.isBlank()) {
                    detectedUrl = metaUrl;
                }
                if (productName != null && !productName.isBlank()) {
                    if (productName.toLowerCase().contains("postgres")) {
                        detectedEngine = "PostgreSQL";
                    } else if (productName.toLowerCase().contains("h2") && !detectedEngine.startsWith("H2")) {
                        detectedEngine = detectedUrl != null && detectedUrl.contains(":mem:") ? "H2_IN_MEMORY_TEST" : "H2_FILE_FALLBACK";
                    }
                }
            } catch (Exception ex) {
                dbUp = false;
                dbError = ex.getMessage();
            }
        } else {
            // Standalone unit construction without DataSource bean cannot prove live DB connectivity
            dbUp = false;
            dbError = "DataSource not initialized";
        }

        Map<String, Object> dbHealth = new HashMap<>();
        dbHealth.put("status", dbUp ? "UP" : "DOWN");
        dbHealth.put("engine", detectedEngine);
        dbHealth.put("url", detectedUrl);
        if (dbError != null) {
            dbHealth.put("error", dbError);
        }

        Map<String, Object> services = new HashMap<>();
        services.put("core-service", dbUp ? "UP" : "DEGRADED");
        services.put("database", dbHealth);
        resp.put("services", services);
        resp.put("status", dbUp ? "ok" : "degraded");

        if (!dbUp) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(resp);
        }
        return ResponseEntity.ok(resp);
    }

    @GetMapping("/health/cameras")
    public ResponseEntity<List<Map<String, Object>>> cameraHealth() {
        if (cameraService == null) {
            return ResponseEntity.ok(List.of());
        }
        List<Camera> cameras = cameraService.getAll();
        List<Map<String, Object>> healthList = cameras.stream().map(cam -> {
            Map<String, Object> m = new HashMap<>();
            m.put("cameraId", cam.getId());
            m.put("name", cam.getName());
            m.put("status", cam.getStatus());
            m.put("fps", cam.getFps());
            m.put("resolution", cam.getResolution());
            m.put("latencyMs", null);
            m.put("packetLossPercent", null);
            return m;
        }).collect(Collectors.toList());

        return ResponseEntity.ok(healthList);
    }
}

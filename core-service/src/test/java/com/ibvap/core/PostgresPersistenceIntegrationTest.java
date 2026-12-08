package com.ibvap.core;

import com.ibvap.core.config.DatabaseConfig;
import com.ibvap.core.controller.AuthController;
import com.ibvap.core.model.*;
import com.ibvap.core.repository.*;
import com.ibvap.core.service.*;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import javax.sql.DataSource;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest(properties = {
    "spring.datasource.url=${TEST_POSTGRES_URL:jdbc:postgresql://localhost:5432/ibvap_test}",
    "spring.datasource.username=${TEST_POSTGRES_USER:ibvap}",
    "spring.datasource.password=${TEST_POSTGRES_PASSWORD:ibvap_secret}",
    "spring.jpa.hibernate.ddl-auto=update",
    "ibvap.db.allow-h2-fallback=false"
})
class PostgresPersistenceIntegrationTest {

    @Autowired
    private DataSource dataSource;

    @Autowired
    private CameraRepository cameraRepository;

    @Autowired
    private VirtualZoneRepository zoneRepository;

    @Autowired
    private VehicleRecordRepository vehicleRepository;

    @Autowired
    private AlertIncidentRepository alertRepository;

    @Autowired
    private IncidentRepository incidentRepository;

    @Autowired
    private AuditEntryRepository auditRepository;

    @Autowired
    private UserRepository userRepository;

    @Autowired
    private CameraService cameraService;

    @Autowired
    private ZoneService zoneService;

    @Autowired
    private AlertService alertService;

    @Autowired
    private VehicleRegistryService vehicleService;

    @Autowired
    private IncidentService incidentService;

    @Autowired
    private AuditService auditService;

    @Test
    void testFullPersistenceStack() {
        TestDatabaseGuard.assertIsolatedTestDatabase(dataSource, true);

        String testSuffix = UUID.randomUUID().toString().substring(0, 6);
        String camId = "cam-pg-" + testSuffix;
        String zoneId = "zone-pg-" + testSuffix;
        String userId = "usr-test-" + testSuffix;
        String actorName = "officer_" + testSuffix;
        VehicleRecord savedVehicle = null;
        Incident savedIncident = null;

        try {
            // 1. Database Engine Verification
            assertEquals("PostgreSQL", DatabaseConfig.ACTIVE_DATABASE_ENGINE, "Isolated test must run against PostgreSQL");
            assertFalse(DatabaseConfig.isProtectedDevDatabase(), "Test must NEVER target protected ibvap dev DB");
            System.out.println("[PostgresTest] Active DB engine: " + DatabaseConfig.ACTIVE_DATABASE_ENGINE
                    + " | URL: " + DatabaseConfig.ACTIVE_DATABASE_URL);

            // 2. Camera Persistence
            Camera cam = new Camera(camId, "Checkpoint Alpha", "North Gate", "rtsp://localhost:8554/live/checkpoint");
            cam.setTestFixture(true);
            cam.setSourceOrigin("INTEGRATION_TEST");
            cameraService.addCamera(cam);
            assertTrue(cameraRepository.findById(camId).isPresent(), "Camera must persist in isolated test database");

            // 3. Virtual Zone Persistence
            VirtualZone zone = new VirtualZone(zoneId, camId, "Restricted Fence", "RESTRICTED",
                    List.of(new VirtualZone.Point2D(0.1, 0.2), new VirtualZone.Point2D(0.9, 0.2), new VirtualZone.Point2D(0.9, 0.8), new VirtualZone.Point2D(0.1, 0.8)));
            zoneService.addZone(zone);
            assertTrue(zoneRepository.findById(zoneId).isPresent(), "Virtual Zone must persist in isolated test database");
            VirtualZone loadedZone = zoneRepository.findById(zoneId).get();
            assertEquals(4, loadedZone.getPolygon().size(), "Zone polygon coordinates must persist exactly");

            // 4. Vehicle Sighting Persistence
            VehicleRecord rec = new VehicleRecord();
            rec.setPlateNumber("HR26DK8337");
            rec.setCameraId(camId);
            rec.setConfidence(0.92);
            savedVehicle = vehicleService.recordObservation(rec);
            List<VehicleRecord> sightings = vehicleRepository.findByNormalizedPlate("HR26DK8337");
            assertFalse(sightings.isEmpty(), "Vehicle plate sighting must persist in isolated test database");

            // 5. Incident & Timeline Persistence
            Event event = new Event();
            event.setCameraId(camId);
            event.setCameraName("Checkpoint Alpha");
            event.setEventType("INTRUSION");
            event.setObjectClass("vehicle");
            event.setTrackId(42L);
            savedIncident = incidentService.fuseEvent(event);
            assertNotNull(savedIncident.getId());
            assertTrue(incidentRepository.findById(savedIncident.getId()).isPresent(), "Fused incident must persist in isolated test database");

            // 6. User and Salted Password Hash Persistence
            String salt = UUID.randomUUID().toString().substring(0, 8);
            String hash = AuthController.hashPassword("SuperSecretPass", salt);
            User testUser = new User(userId, actorName, hash, "OPERATOR", "Field Officer");
            userRepository.save(testUser);
            assertTrue(userRepository.findById(testUser.getId()).isPresent());
            User loadedUser = userRepository.findById(testUser.getId()).get();
            assertTrue(AuthController.verifyPassword("SuperSecretPass", loadedUser.getPasswordHash()), "Salted password hash must verify successfully");
            assertFalse(AuthController.verifyPassword("WrongPass", loadedUser.getPasswordHash()), "Invalid password must be rejected");

            // 7. Append-only Audit Log Persistence
            auditService.log(actorName, "ACKNOWLEDGE", "ALERT", "alert-" + testSuffix, Map.of("action", "test_ack"));
            List<AuditEntry> auditEntries = auditRepository.findAll();
            assertFalse(auditEntries.isEmpty(), "Audit log entries must persist in isolated test database");
            assertTrue(auditEntries.stream().anyMatch(a -> a.getActor().equals(actorName) && "ACKNOWLEDGE".equals(a.getAction())),
                    "Audit log must contain the exact officer action");
        } finally {
            // Re-verify isolated DB before cleaning up ONLY this test's synthetic fixtures in ibvap_test
            TestDatabaseGuard.assertIsolatedTestDatabase(dataSource, true);
            if (savedVehicle != null && savedVehicle.getId() != null) {
                vehicleRepository.deleteById(savedVehicle.getId());
            }
            zoneRepository.deleteById(zoneId);
            if (savedIncident != null && savedIncident.getId() != null) {
                incidentRepository.deleteById(savedIncident.getId());
            }
            cameraRepository.deleteById(camId);
            userRepository.deleteById(userId);
        }
    }
}

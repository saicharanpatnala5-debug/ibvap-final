package com.ibvap.core;

import com.ibvap.core.config.DatabaseConfig;
import com.ibvap.core.model.*;
import com.ibvap.core.repository.*;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import java.util.List;

@SpringBootTest(properties = {
    "spring.datasource.url=jdbc:h2:file:./data/ibvap;DB_CLOSE_DELAY=-1;AUTO_SERVER=TRUE;MODE=PostgreSQL",
    "spring.datasource.username=ibvap",
    "spring.datasource.password=ibvap_secret"
})
public class Task1DatabaseInspectorTest {

    @Autowired
    private AlertIncidentRepository alertRepository;

    @Autowired
    private IncidentRepository incidentRepository;

    @Autowired
    private EventRepository eventRepository;

    @Autowired
    private VehicleRecordRepository vehicleRepository;

    @Autowired
    private CameraRepository cameraRepository;

    @Autowired
    private VirtualZoneRepository zoneRepository;

    @Autowired
    private AuditEntryRepository auditRepository;

    @Test
    void inspectDatabaseTables() {
        System.out.println("=== TASK 1 DATABASE INSPECTION ===");
        System.out.println("Active DB Engine: " + DatabaseConfig.ACTIVE_DATABASE_ENGINE);
        System.out.println("Active DB URL: " + DatabaseConfig.ACTIVE_DATABASE_URL);

        List<Camera> cameras = cameraRepository.findAll();
        System.out.println("\n[Cameras count: " + cameras.size() + "]");
        cameras.forEach(c -> System.out.println("  Camera: id=" + c.getId() + ", name=" + c.getName()));

        List<VirtualZone> zones = zoneRepository.findAll();
        System.out.println("\n[Zones count: " + zones.size() + "]");
        zones.forEach(z -> System.out.println("  Zone: id=" + z.getId() + ", name=" + z.getName() + ", camId=" + z.getCameraId()));

        List<AlertIncident> alerts = alertRepository.findAll();
        System.out.println("\n[Alerts count: " + alerts.size() + "]");
        alerts.forEach(a -> System.out.println("  Alert: id=" + a.getId() + ", camId=" + a.getCameraId() + ", sev=" + a.getSeverity() + ", type=" + a.getType() + ", desc=" + a.getDescription() + ", time=" + a.getTimestamp()));

        List<Incident> incidents = incidentRepository.findAll();
        System.out.println("\n[Incidents count: " + incidents.size() + "]");
        incidents.forEach(i -> System.out.println("  Incident: id=" + i.getId() + ", num=" + i.getIncidentNumber() + ", camId=" + i.getCameraId() + ", title=" + i.getTitle() + ", desc=" + i.getDescription() + ", sev=" + i.getSeverity() + ", time=" + i.getStartedAt()));

        List<Event> events = eventRepository.findAll();
        System.out.println("\n[Events count: " + events.size() + "]");
        events.forEach(e -> System.out.println("  Event: id=" + e.getId() + ", type=" + e.getEventType() + ", camId=" + e.getCameraId() + ", trackId=" + e.getTrackId() + ", time=" + e.getTimestamp()));

        List<VehicleRecord> vehicles = vehicleRepository.findAll();
        System.out.println("\n[Vehicles count: " + vehicles.size() + "]");
        vehicles.forEach(v -> System.out.println("  Vehicle: id=" + v.getId() + ", plate=" + v.getPlateNumber() + ", status=" + v.getStatus() + ", camId=" + v.getCameraId() + ", time=" + v.getRecordedAt()));

        List<AuditEntry> auditLogs = auditRepository.findAll();
        System.out.println("\n[Audit Logs count: " + auditLogs.size() + "]");
        auditLogs.forEach(al -> System.out.println("  Audit: id=" + al.getId() + ", actor=" + al.getActor() + ", action=" + al.getAction() + ", targetType=" + al.getTargetType() + ", time=" + al.getTimestamp()));

        System.out.println("\n=== END OF DATABASE INSPECTION ===");
    }
}

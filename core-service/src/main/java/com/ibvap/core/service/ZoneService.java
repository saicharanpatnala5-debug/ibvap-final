package com.ibvap.core.service;

import com.ibvap.core.model.VirtualZone;
import com.ibvap.core.repository.VirtualZoneRepository;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;

@Service
public class ZoneService {
    private final VirtualZoneRepository zoneRepository;
    private final AuditService auditService;
    private final Map<String, VirtualZone> fallbackZones = new ConcurrentHashMap<>();

    @Autowired(required = false)
    public ZoneService(VirtualZoneRepository zoneRepository, AuditService auditService) {
        this.zoneRepository = zoneRepository;
        this.auditService = auditService;
    }

    public ZoneService(AuditService auditService) {
        this(null, auditService);
    }

    public List<VirtualZone> getAll() {
        if (zoneRepository != null) {
            return zoneRepository.findAll();
        }
        return new ArrayList<>(fallbackZones.values());
    }

    public List<VirtualZone> getByCameraId(String cameraId) {
        if (zoneRepository != null) {
            return zoneRepository.findByCameraId(cameraId);
        }
        return fallbackZones.values().stream()
                .filter(z -> Objects.equals(z.getCameraId(), cameraId))
                .collect(Collectors.toList());
    }

    public Optional<VirtualZone> getById(String id) {
        if (zoneRepository != null) {
            return zoneRepository.findById(id);
        }
        return Optional.ofNullable(fallbackZones.get(id));
    }

    @Transactional
    public VirtualZone addZone(VirtualZone zone) {
        if (zone.getId() == null || zone.getId().trim().isEmpty()) {
            zone.setId(UUID.randomUUID().toString());
        }

        if (zoneRepository != null) {
            zone = zoneRepository.save(zone);
        } else {
            fallbackZones.put(zone.getId(), zone);
        }

        auditService.log("operator", "CREATE", "ZONE", zone.getId(),
                Map.of("name", zone.getName() != null ? zone.getName() : "Zone",
                       "type", zone.getType() != null ? zone.getType() : "RESTRICTED",
                       "cameraId", zone.getCameraId() != null ? zone.getCameraId() : ""));
        return zone;
    }

    @Transactional
    public Optional<VirtualZone> updateZone(String id, VirtualZone updated) {
        Optional<VirtualZone> existingOpt = getById(id);
        if (existingOpt.isEmpty()) return Optional.empty();
        VirtualZone existing = existingOpt.get();
        if (updated.getName() != null) existing.setName(updated.getName());
        if (updated.getType() != null) existing.setType(updated.getType());
        if (updated.getPolygon() != null && !updated.getPolygon().isEmpty()) existing.setPolygon(updated.getPolygon());
        if (updated.getColor() != null) existing.setColor(updated.getColor());
        if (updated.getDirection() != null) existing.setDirection(updated.getDirection());
        if (updated.getAlertOnClasses() != null) existing.setAlertOnClasses(updated.getAlertOnClasses());
        if (updated.getDwellThresholdSec() != null) existing.setDwellThresholdSec(updated.getDwellThresholdSec());
        existing.setActive(updated.isActive());

        if (zoneRepository != null) {
            existing = zoneRepository.save(existing);
        } else {
            fallbackZones.put(id, existing);
        }

        auditService.log("operator", "UPDATE", "ZONE", id, Map.of("name", existing.getName(), "active", existing.isActive()));
        return Optional.of(existing);
    }

    @Transactional
    public boolean deleteZone(String id) {
        Optional<VirtualZone> existing = getById(id);
        if (existing.isPresent()) {
            if (zoneRepository != null) {
                zoneRepository.deleteById(id);
            } else {
                fallbackZones.remove(id);
            }
            auditService.log("operator", "DELETE", "ZONE", id, Map.of("name", existing.get().getName()));
            return true;
        }
        return false;
    }

    @Transactional
    public void clear() {
        if (zoneRepository != null) {
            zoneRepository.deleteAll();
        }
        fallbackZones.clear();
    }
}

package com.ibvap.core;

import com.ibvap.core.model.VehicleRecord;
import com.ibvap.core.repository.VehicleRecordRepository;
import com.ibvap.core.service.AuditService;
import com.ibvap.core.service.VehicleRegistryService;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

@SpringBootTest
@ActiveProfiles("test")
class Stage5VehicleRegistryContractTest {

    @Autowired
    private VehicleRegistryService vehicleRegistryService;

    @Autowired
    private VehicleRecordRepository vehicleRepository;

    @Autowired
    private AuditService auditService;

    @Test
    void acceptsThreeAndFourDigitPlusBharatFormatsAndPersistsCropsAndCorrections() {
        List<String> validPlates = List.of(
                "TN55CZ5446",
                "KA01MW4498",
                "HR51AZ3919",
                "KA03S453",
                "KA51AB130",
                "DL1C123",
                "22BH1234AB"
        );

        for (String plate : validPlates) {
            VehicleRecord obs = new VehicleRecord();
            obs.setPlateNumber(plate);
            obs.setConfidence(0.91);
            obs.setCameraId("cam-stage5-test");
            obs.setCameraName("Stage 5 Test Gate");
            obs.setPlateCropBase64("data:image/jpeg;base64,PLATECROP");
            obs.setVehicleCropBase64("data:image/jpeg;base64,VEHCROP");
            VehicleRecord saved = vehicleRegistryService.recordObservation(obs);
            assertNotNull(saved, "Should save observation for " + plate);
            assertNotEquals("LOW_CONFIDENCE", saved.getStatus(), "Valid format should not be downgraded: " + plate);
            assertEquals("data:image/jpeg;base64,PLATECROP", saved.getPlateCropBase64());
            assertEquals("data:image/jpeg;base64,VEHCROP", saved.getVehicleCropBase64());
        }

        VehicleRecord invalidRec = new VehicleRecord();
        invalidRec.setPlateNumber("KA51ABK51");
        invalidRec.setConfidence(0.88);
        invalidRec.setCameraId("cam-stage5-test");
        VehicleRecord savedInvalid = vehicleRegistryService.recordObservation(invalidRec);
        assertEquals("LOW_CONFIDENCE", savedInvalid.getStatus());

        VehicleRecord corrected = vehicleRegistryService.correctPlate("KA51ABK51", "KA51AB130", "test-op")
                .orElseThrow();
        assertEquals("KA51AB130", corrected.getNormalizedPlate());
        assertEquals("VALID_FORMAT", corrected.getStatus());

        VehicleRecord reloaded = vehicleRepository.findTopByNormalizedPlateOrderByRecordedAtDesc("KA51AB130")
                .orElseThrow();
        assertEquals("KA51AB130", reloaded.getPlateNumber());
    }
}

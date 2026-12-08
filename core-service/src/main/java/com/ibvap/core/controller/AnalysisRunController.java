package com.ibvap.core.controller;

import com.ibvap.core.model.AnalysisRun;
import com.ibvap.core.service.AnalysisRunService;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/api/analyses")
public class AnalysisRunController {
    private final AnalysisRunService analysisRunService;

    public AnalysisRunController(AnalysisRunService analysisRunService) {
        this.analysisRunService = analysisRunService;
    }

    @PostMapping
    public ResponseEntity<?> upsertRun(@RequestBody AnalysisRun run) {
        try {
            AnalysisRun saved = analysisRunService.saveOrUpdateRun(run);
            return ResponseEntity.ok(saved);
        } catch (IllegalArgumentException ex) {
            return ResponseEntity.badRequest().body(Map.of("error", ex.getMessage()));
        }
    }

    @GetMapping
    public ResponseEntity<List<AnalysisRun>> listRuns(
            @RequestParam(required = false) String cameraId,
            @RequestParam(required = false) String clipHash,
            @RequestParam(required = false) String status) {
        return ResponseEntity.ok(analysisRunService.getAll(cameraId, clipHash, status));
    }

    @GetMapping("/{analysisId}")
    public ResponseEntity<AnalysisRun> getRun(@PathVariable String analysisId) {
        return analysisRunService.getById(analysisId)
                .map(ResponseEntity::ok)
                .orElse(ResponseEntity.notFound().build());
    }

    @GetMapping("/by-camera/{cameraId}")
    public ResponseEntity<List<AnalysisRun>> getRunsByCamera(
            @PathVariable String cameraId,
            @RequestParam(required = false, defaultValue = "false") boolean completedOnly) {
        return ResponseEntity.ok(analysisRunService.getByCameraId(cameraId, completedOnly));
    }

    @GetMapping("/latest")
    public ResponseEntity<AnalysisRun> getLatestCompletedRun(
            @RequestParam String cameraId,
            @RequestParam(required = false) String clipHash) {
        return analysisRunService.getLatestCompleted(cameraId, clipHash)
                .map(ResponseEntity::ok)
                .orElse(ResponseEntity.notFound().build());
    }
}

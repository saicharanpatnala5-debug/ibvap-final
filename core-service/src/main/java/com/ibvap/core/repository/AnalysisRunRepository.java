package com.ibvap.core.repository;

import com.ibvap.core.model.AnalysisRun;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Optional;

@Repository
public interface AnalysisRunRepository extends JpaRepository<AnalysisRun, String> {
    Optional<AnalysisRun> findByCameraIdAndClipHashAndPipelineVersion(String cameraId, String clipHash, String pipelineVersion);
    List<AnalysisRun> findByCameraIdOrderByCreatedAtDesc(String cameraId);
    List<AnalysisRun> findByCameraIdAndStatusOrderByCompletedAtDesc(String cameraId, String status);
    Optional<AnalysisRun> findTopByCameraIdAndStatusOrderByCompletedAtDesc(String cameraId, String status);
    Optional<AnalysisRun> findTopByCameraIdAndClipHashAndStatusOrderByCompletedAtDesc(String cameraId, String clipHash, String status);
    List<AnalysisRun> findAllByOrderByCreatedAtDesc();
}

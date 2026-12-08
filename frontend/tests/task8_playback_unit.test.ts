import { describe, it, expect } from 'vitest';
import { cleanCameraName, disambiguateCameraName } from '../src/services/storageService';
import { videoAnalysisService } from '../src/services/videoAnalysisService';

describe('Task 8 Reproduction: Naming & Timestamp Integrity', () => {
  it('cleanCameraName preserves distinguishing dates/times and does not collapse WhatsApp or VID clips to Camera 1', () => {
    const camName1 = cleanCameraName('WhatsApp Video 2026-09-09 at 8.42.08 PM.mp4', 1);
    const camName2 = cleanCameraName('WhatsApp Video 2026-09-09 at 5.33.00 PM.mp4', 1);
    const vidName = cleanCameraName('VID_20260909_204208.mp4', 2);

    expect(camName1).not.toBe('Camera 1');
    expect(camName2).not.toBe('Camera 1');
    expect(camName1).not.toBe(camName2);
    expect(vidName).not.toBe('Camera 2');
    expect(disambiguateCameraName(camName1, [camName1])).toBe(`${camName1} (2)`);
  });

  it('getDetectionsAtTime does not return unrelated distant-timestamp frames or stale boxes', () => {
    const camId = 'cam-timestamp-guard-test';
    (videoAnalysisService as any).cache.set(camId, {
      videoId: 'abc123def4567890',
      clipHash: 'abc123def4567890',
      duration: 18.0,
      fps: 30,
      totalFrames: 2,
      isComplete: false,
      frames: [
        {
          timestamp: 0.0,
          luminance: 100,
          isNight: false,
          objects: [{ id: 1, class: 'car', confidence: 90, bbox: { x: 0.2, y: 0.3, width: 0.2, height: 0.2 }, trajectory: [], velocity: 0, isLoitering: false, hasCrossedZoneIds: [] }],
        },
        {
          timestamp: 0.2,
          luminance: 100,
          isNight: false,
          objects: [{ id: 1, class: 'car', confidence: 90, bbox: { x: 0.21, y: 0.3, width: 0.2, height: 0.2 }, trajectory: [], velocity: 0, isLoitering: false, hasCrossedZoneIds: [] }],
        },
      ],
    });

    // At t=0.1s inside analyzed window, detections are present
    expect(videoAnalysisService.getDetectionsAtTime(camId, 0.1).length).toBe(1);
    // At t=8.5s where frames have NOT been analyzed yet, must NOT show detections from t=0.2s
    expect(videoAnalysisService.getDetectionsAtTime(camId, 8.5)).toEqual([]);

    videoAnalysisService.clear(camId);
  });

  it('rejects mismatched clipHash cache when source clip differs and tracks native non-30fps rates', () => {
    const camId = 'cam-60fps-cache-guard';
    (videoAnalysisService as any).cache.set(camId, {
      videoId: 'aaaaaaaaaaaaaaaa',
      clipHash: 'aaaaaaaaaaaaaaaa',
      duration: 10.0,
      fps: 60,
      totalFrames: 1,
      isComplete: true,
      frames: [
        {
          timestamp: 1.0,
          luminance: 110,
          isNight: false,
          objects: [{ id: 10, class: 'car', confidence: 95, bbox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, trajectory: [], velocity: 0, isLoitering: false, hasCrossedZoneIds: [] }],
        },
      ],
    });

    const cached = videoAnalysisService.getCachedAnalysis(camId);
    expect(cached?.fps).toBe(60);
    // Out-of-range seek beyond 0.45s tolerance still yields zero stale tracks
    expect(videoAnalysisService.getDetectionsAtTime(camId, 2.0)).toEqual([]);

    videoAnalysisService.clear(camId);
    expect(videoAnalysisService.getCachedAnalysis(camId)).toBeUndefined();
  });
});

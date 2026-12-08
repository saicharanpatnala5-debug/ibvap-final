import { describe, it, expect } from 'vitest';
import { getAuthoritativeAnalysis } from '../server';

describe('Task 9 - Gateway Copilot Authoritative Plate Hygiene', () => {
  it('excludes placeholder and truncated 0-digit candidates while retaining confirmed plates and grounded counts', () => {
    const analysis = getAuthoritativeAnalysis({
      analysisRun: {
        analysisId: 'run-task9-test',
        cameraId: 'cam-test',
        clipHash: 'b4fe5506f262a309',
        status: 'COMPLETED',
        totalVehicles: 32,
        totalPedestrians: 5,
        movingCount: 13,
        stationaryCount: 19,
        classBreakdown: {
          car: 25,
          two_wheeler: 6,
          auto_rickshaw: 1,
          pedestrian: 5,
        },
        plateObservations: [
          { plate: 'TN55CZ5446', confidence: 100, isValidFormat: true, trackId: 1, objectClass: 'car' },
          { plate: 'KA01MW4498', confidence: 99.8, isValidFormat: true, trackId: 36, objectClass: 'car' },
          { plate: 'HR51AZ3919', confidence: 100, isValidFormat: true, trackId: 24, objectClass: 'car' },
          { plate: 'UNREADBE', confidence: 62.9, isValidFormat: false, trackId: 58, objectClass: 'auto-rickshaw' },
          { plate: 'NREAULE', confidence: 45.7, isValidFormat: false, trackId: 45, objectClass: 'car' },
          { plate: 'KA01MV', confidence: 91.4, isValidFormat: false, trackId: 95, objectClass: 'car' },
        ],
        timingMetrics: { totalFrames: 90, durationSec: 17.87 },
      },
    });

    expect(analysis).not.toBeNull();
    expect(analysis!.totalVehicles).toBe(32);
    expect(analysis!.totalPedestrians).toBe(5);
    expect(analysis!.confirmedPlates.map((p) => p.plate)).toEqual(['TN55CZ5446', 'KA01MW4498', 'HR51AZ3919']);
    const reviewPlates = analysis!.reviewPlates.map((p) => p.plate);
    expect(reviewPlates).not.toContain('UNREADBE');
    expect(reviewPlates).not.toContain('NREAULE');
    expect(reviewPlates).not.toContain('KA01MV');
  });
});

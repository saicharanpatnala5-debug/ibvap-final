import { describe, it, expect } from 'vitest';
import {
  generateGroundedFallbackResponse,
  getAuthoritativeAnalysis,
  MISSING_ANALYSIS_MESSAGE,
} from '../server';

describe('Grounded Authoritative Analysis Fallback Engine', () => {
  const sampleRunContext = {
    cameraId: 'cam-west',
    analysisId: 'run-alpha-101',
    clipHash: 'a1b2c3d4e5f60001',
    cameras: [{ id: 'cam-west', name: 'Perimeter West Gate' }],
    alerts: [
      {
        id: 'alert-1234',
        cameraId: 'cam-west',
        title: 'Virtual Fence Crossing',
        severity: 'critical',
        riskScore: 85,
        zoneName: 'North Gate Perimeter',
        cameraName: 'Perimeter West Gate',
        status: 'OPEN',
        description: 'Vehicle entered restricted North Gate shoulder',
      },
    ],
    entities: [
      { id: 101, class: 'person', confidence: 0.92 },
      { id: 102, class: 'car', confidence: 0.88 },
    ],
    zones: [{ name: 'North Gate Perimeter', enabled: true }],
    videoTime: 4.5,
    analysisRun: {
      analysisId: 'run-alpha-101',
      cameraId: 'cam-west',
      cameraName: 'Perimeter West Gate',
      clipHash: 'a1b2c3d4e5f60001',
      status: 'COMPLETED',
      totalVehicles: 7,
      totalPedestrians: 3,
      movingCount: 5,
      stationaryCount: 2,
      classBreakdown: {
        car: 4,
        two_wheeler: 2,
        truck_bus: 1,
        auto_rickshaw: 0,
        pedestrian: 3,
        totalTracks: 10,
      },
      plateObservations: [
        {
          plate: 'MH12AB1234',
          confidence: 98.4,
          isValidFormat: true,
          validationStatus: 'Valid format',
          objectClass: 'car',
          vehicleColor: 'white',
          trackId: 102,
        },
        {
          plate: 'KA05XY99',
          confidence: 62.0,
          isValidFormat: false,
          validationStatus: 'Low confidence - needs review',
          objectClass: 'two_wheeler',
          trackId: 105,
        },
        {
          plate: 'UNREADBA',
          confidence: 80.0,
          isValidFormat: false,
        },
      ],
      timingMetrics: {
        durationSec: 12.0,
        totalFrames: 60,
      },
    },
    frames: [
      {
        timestamp: 4.5,
        objects: [
          { id: 101, class: 'person' },
          { id: 102, class: 'car', anpr: { isReadable: true, plateText: 'MH12AB1234' } },
        ],
      },
    ],
  };

  it('ignores spoofed client completedAnalysis and returns missing-analysis message when analysisRun is absent or INCOMPLETE', () => {
    expect(
      getAuthoritativeAnalysis({
        completedAnalysis: { totalVehicles: 999, totalTracks: 999 },
      })
    ).toBeNull();

    const noRun = generateGroundedFallbackResponse('explain scene', {
      cameras: [{ id: 'cam-1', name: 'Upload 1' }],
      entities: [{ id: 1, class: 'car' }],
    });
    expect(noRun).toContain('OFFLINE MODE');
    expect(noRun).toContain(MISSING_ANALYSIS_MESSAGE);
    expect(noRun).not.toContain('TN55CZ5446');
    expect(noRun).not.toContain('32');

    const incomplete = generateGroundedFallbackResponse('how many vehicles?', {
      analysisRun: { analysisId: 'r-inc', status: 'INCOMPLETE', totalVehicles: 99 },
    });
    expect(incomplete).toContain(MISSING_ANALYSIS_MESSAGE);
    expect(incomplete).not.toContain('99');
  });

  it('handles null, undefined, and empty telemetry safely without throwing', () => {
    expect(() => generateGroundedFallbackResponse('explain', null)).not.toThrow();
    expect(() => generateGroundedFallbackResponse('who', {})).not.toThrow();
    expect(() =>
      generateGroundedFallbackResponse('vehicles', { alerts: [null, undefined], entities: [{}] })
    ).not.toThrow();
  });

  it('produces grounded 3-4 sentence overview strictly from completed analysis_run data', () => {
    const res = generateGroundedFallbackResponse('explain what is going on', sampleRunContext);
    expect(res).toContain('Perimeter West Gate');
    expect(res).toContain('7 unique vehicles');
    expect(res).toContain('4 cars, 2 two-wheelers, 1 truck/bus');
    expect(res).toContain('3 unique pedestrians');
    expect(res).toContain('5 moving and 2 stationary');
    expect(res).toContain('MH12AB1234');
    expect(res).toContain('KA05XY99');
    expect(res).toContain('1 alert(s)');
    expect(res).not.toContain('UNREADBA');
    expect(res).not.toContain('TN55CZ5446');
    expect(res).not.toContain('nighttime roadway');
  });

  it('reports exact vehicle, class, pedestrian, moving/stationary, and visible-now counts deterministically', () => {
    const q = 'how many vehicles and pedestrians were detected?';
    const res1 = generateGroundedFallbackResponse(q, sampleRunContext);
    const res2 = generateGroundedFallbackResponse(q, sampleRunContext);
    expect(res1).toBe(res2);
    expect(res1).toContain('7 unique vehicles');
    expect(res1).toContain('3 unique pedestrians');
    expect(res1).toContain('10 total tracks');
    expect(res1).toContain('5 were moving and 2 were stationary');
    expect(res1).toContain('At playback time 4.5s, 1 vehicle and 1 pedestrian are currently visible');
  });

  it('reports alerts and triggers accurately from database alerts', () => {
    const res = generateGroundedFallbackResponse('why did the alert fire?', sampleRunContext);
    expect(res).toContain('Security Incidents Status (1 logged');
    expect(res).toContain('Virtual Fence Crossing');
    expect(res).toContain('North Gate Perimeter');
    expect(res).toContain('Risk Score: 85');
  });

  it('filters UNREAD* strings and reports confirmed vs review plates from run observations', () => {
    const res = generateGroundedFallbackResponse('show plates read and needing review', sampleRunContext);
    expect(res).toContain('Confirmed Valid Plates (1)');
    expect(res).toContain('MH12AB1234');
    expect(res).toContain('Needs Review (1)');
    expect(res).toContain('KA05XY99');
    expect(res).toContain('Without Readable Plate (5)');
    expect(res).not.toContain('UNREADBA');
  });

  it('looks up frame-level events dynamically by queried timestamp without fixed 10.0s defaults', () => {
    const resMatch = generateGroundedFallbackResponse('what happened at 4.5s?', sampleRunContext);
    expect(resMatch).toContain('t = 4.5s');
    expect(resMatch).toContain('Track #101 (person)');
    expect(resMatch).toContain('Track #102 (car) [Plate: MH12AB1234]');
    expect(resMatch).not.toContain('Track #36');

    const resFar = generateGroundedFallbackResponse('what happened at 10.0s?', sampleRunContext);
    expect(resFar).toContain('No stored frame-level timeline sample matches t = 10.0s');
    expect(resFar).not.toContain('TN55CZ5446');
  });

  it('reports virtual zones, tactical recommendations, and weapon candidates dynamically', () => {
    const resZones = generateGroundedFallbackResponse('which zone had activity?', sampleRunContext);
    expect(resZones).toContain('North Gate Perimeter');

    const resRec = generateGroundedFallbackResponse('recommend actions', sampleRunContext);
    expect(resRec).toContain('KA05XY99');
    expect(resRec).toContain('Review 1 open/logged alert');

    const resCleanWeapon = generateGroundedFallbackResponse('any weapons detected?', sampleRunContext);
    expect(resCleanWeapon).toContain('0 possible weapon candidates');

    const resFlagWeapon = generateGroundedFallbackResponse('any weapons detected?', {
      ...sampleRunContext,
      weapons: [{ subclass: 'firearm', confidence: 0.85, verificationStatus: 'Needs operator verification' }],
    });
    expect(resFlagWeapon).toContain('1 Possible Weapon Candidate(s) Flagged');
    expect(resFlagWeapon).toContain('persons are never labeled as armed or hostile');
  });
});

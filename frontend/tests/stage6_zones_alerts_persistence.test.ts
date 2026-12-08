import { describe, it, expect, beforeEach } from 'vitest';
import { AlertEngine } from '../src/services/alertEngine';
import { CameraFeedItem, TrackedObject, VirtualZone } from '../src/types';

describe('Stage 6 — Tripwires, Loitering Isolation & Wall-Clock Alert Timestamps', () => {
  let engine: AlertEngine;
  let camera: CameraFeedItem;

  beforeEach(() => {
    engine = new AlertEngine({ loiterDwellThresholdSec: 5.0 });
    camera = {
      id: 'cam-stage6-01',
      name: 'Sector 2 Gate',
      sourceType: 'file',
      status: 'active',
      fps: 30,
      resolution: { width: 1280, height: 720 },
      sourceUrl: '/samples/test.mp4',
      isNightMode: false,
      createdAt: Date.now(),
      zones: [],
    };
  });

  const makeTrack = (x: number, y: number, id = 11, cls: TrackedObject['class'] = 'pedestrian'): TrackedObject => ({
    id,
    class: cls,
    confidence: 90,
    confidenceTier: 'high',
    bbox: { x, y: y - 0.1, width: 0.05, height: 0.1 },
    lastSeenTimestamp: Date.now(),
    firstSeenTimestamp: Date.now() - 1000,
    trajectory: [],
    velocity: 10,
    direction: 'East',
    isLoitering: false,
    hasCrossedZoneIds: [],
  });

  it('triggers directional line tripwire only when footpoint trajectory actually intersects in configured direction', () => {
    const tripwire: VirtualZone = {
      id: 'line-lr',
      cameraId: camera.id,
      name: 'West-to-East Barrier',
      type: 'line',
      direction: 'left_to_right',
      points: [
        { x: 0.5, y: 0.2 },
        { x: 0.5, y: 0.8 },
      ],
      enabled: true,
      color: '#f59e0b',
      alertOnClasses: ['pedestrian', 'car'],
      createdAt: Date.now(),
    };
    camera.zones = [tripwire];

    // Frame 1: stationary next to line does NOT spuriously fire
    const alerts1 = engine.evaluate({ camera, tracks: [makeTrack(0.45, 0.5)], videoTime: 1.0, isNightMode: false });
    expect(alerts1.length).toBe(0);

    // Frame 2: crossing left -> right triggers exactly once
    const alerts2 = engine.evaluate({ camera, tracks: [makeTrack(0.55, 0.5)], videoTime: 1.5, isNightMode: false });
    expect(alerts2.length).toBe(1);
    expect(alerts2[0].ruleType).toBe('zone_entry');

    // Separate track crossing right -> left must NOT trigger a left_to_right tripwire
    engine.evaluate({ camera, tracks: [makeTrack(0.58, 0.5, 22)], videoTime: 3.0, isNightMode: false });
    const alertsWrongWay = engine.evaluate({ camera, tracks: [makeTrack(0.42, 0.5, 22)], videoTime: 3.5, isNightMode: false });
    expect(alertsWrongWay.length).toBe(0);
  });

  it('uses wall-clock epoch ms for alert timestamps while keeping videoTime in seconds (no 1970 dates)', () => {
    camera.zones = [
      {
        id: 'poly-1',
        cameraId: camera.id,
        name: 'Buffer Zone',
        type: 'polygon',
        points: [
          { x: 0.1, y: 0.1 },
          { x: 0.6, y: 0.1 },
          { x: 0.6, y: 0.6 },
          { x: 0.1, y: 0.6 },
        ],
        enabled: true,
        color: '#ef4444',
        alertOnClasses: ['pedestrian'],
        createdAt: Date.now(),
      },
    ];

    const beforeMs = Date.now();
    const alerts = engine.evaluate({
      camera,
      tracks: [makeTrack(0.3, 0.3, 33, 'pedestrian')],
      videoTime: 10.2,
      isNightMode: false,
    });
    expect(alerts.length).toBe(1);
    expect(alerts[0].videoTime).toBe(10.2);
    expect(alerts[0].timestamp).toBeGreaterThanOrEqual(beforeMs);
    expect(new Date(alerts[0].timestamp).getUTCFullYear()).toBeGreaterThanOrEqual(2025);
  });
});

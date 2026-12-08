import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  loadStoredCameras,
  STORAGE_KEYS,
  PIPELINE_SCHEMA_VERSION,
  PIPELINE_RUN_ID,
} from '../src/services/storageService';
import {
  sanitizeHydratedCameraRecord,
  probeCameraSource,
  partitionCamerasByHealth,
  computeFeedCounters,
} from '../src/services/cameraHydration';

describe('Task 8.2: Persisted Blob, Media Probe, Fixture Isolation & Feed Counters', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {} });
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    });
  });

  it('never retains persisted expired blob: URLs as valid active file sources in loadStoredCameras', () => {
    localStorage.setItem(
      STORAGE_KEYS.CAMERAS,
      JSON.stringify({
        schemaVersion: PIPELINE_SCHEMA_VERSION,
        runId: PIPELINE_RUN_ID,
        savedAt: Date.now(),
        data: [
          {
            id: 'cam-legacy-blob',
            name: 'Camera 1',
            sourceType: 'file',
            sourceUrl: 'blob:http://localhost:3000/0cb9aae0-45d9-4fe1-a19b-1f07d2ed25ec',
            fileName: 'WhatsApp Video 2026-09-09 at 8.42.08 PM.mp4',
            status: 'active',
            fps: 30,
            isNightMode: false,
            zones: [],
            createdAt: Date.now(),
          },
        ],
      })
    );

    const loaded = loadStoredCameras();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].sourceUrl.startsWith('blob:')).toBe(false);
    expect(loaded[0].healthClassification).toBe('RELINK_REQUIRED');
  });

  it('validates durable uploaded media via HEAD and rejects missing 404 files', async () => {
    const hydrated = sanitizeHydratedCameraRecord({
      id: 'cam-durable-1',
      name: 'Camera 1',
      location: 'street.mp4',
      streamUrl: '/api/vision/media/b4fe5506f262a309.mp4',
      status: 'ONLINE',
      fps: 30,
      isTestFixture: false,
    });
    expect(hydrated.isTestFixture).toBe(false);
    expect(hydrated.clipHash).toBe('b4fe5506f262a309');

    const okFetch = vi.fn(async () => new Response(null, { status: 200 }));
    const readyCam = await probeCameraSource(hydrated, okFetch as unknown as typeof fetch);
    expect(readyCam.healthClassification).toBe('READY');
    expect(readyCam.status).toBe('active');
    expect(okFetch).toHaveBeenCalledWith(
      '/api/vision/media/b4fe5506f262a309.mp4',
      expect.objectContaining({ method: 'HEAD' })
    );

    const missingFetch = vi.fn(async () => new Response(null, { status: 404 }));
    const missingCam = await probeCameraSource(hydrated, missingFetch as unknown as typeof fetch);
    expect(missingCam.healthClassification).toBe('UNAVAILABLE');
    expect(missingCam.status).toBe('error');
  });

  it('marks unreachable RTSP streams UNAVAILABLE and never misclassifies generic names as test fixtures', async () => {
    const genuineGenericCam = sanitizeHydratedCameraRecord({
      id: 'cam-user-checkpoint',
      name: 'Checkpoint Alpha',
      location: 'rtsp://10.10.0.50:554/gate',
      streamUrl: 'rtsp://10.10.0.50:554/gate',
      status: 'ONLINE',
      fps: 25,
      isTestFixture: false,
    });
    expect(genuineGenericCam.healthClassification).not.toBe('ARCHIVED_TEST_FIXTURE');

    const failStreamFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ valid: false, reachable: false, message: 'Unable to load media stream' }),
          { status: 200 }
        )
    );
    const unavailableCam = await probeCameraSource(genuineGenericCam, failStreamFetch as unknown as typeof fetch);
    expect(unavailableCam.healthClassification).toBe('UNAVAILABLE');
    expect(unavailableCam.status).toBe('error');
  });

  it('partitions Ready, Unavailable/Relink, and Archived/Fixture feeds and computes accurate counters', () => {
    const items = [
      sanitizeHydratedCameraRecord({
        id: 'cam-blob-1',
        name: 'Camera 1',
        location: 'clip.mp4',
        streamUrl: 'blob:http://localhost:3000/aaa',
      }),
      sanitizeHydratedCameraRecord({
        id: 'cam-blob-2',
        name: 'Camera 1',
        location: 'clip.mp4',
        streamUrl: 'blob:http://localhost:3000/bbb',
      }),
      sanitizeHydratedCameraRecord({
        id: 'cam-pg-1111',
        name: 'Checkpoint Alpha',
        location: 'North Gate',
        streamUrl: 'rtsp://localhost:8554/live/checkpoint',
        isTestFixture: true,
      }),
      sanitizeHydratedCameraRecord({
        id: 'cam-pg-2222',
        name: 'Checkpoint Alpha',
        location: 'North Gate',
        streamUrl: 'rtsp://localhost:8554/live/checkpoint',
        isTestFixture: true,
      }),
      {
        ...sanitizeHydratedCameraRecord({
          id: 'cam-rtsp-down',
          name: 'South Gate',
          streamUrl: 'rtsp://192.168.1.99:554/main',
        }),
        healthClassification: 'UNAVAILABLE' as const,
        status: 'error' as const,
      },
      {
        ...sanitizeHydratedCameraRecord({
          id: 'cam-active-ok',
          name: 'Gate Durable',
          streamUrl: '/api/vision/media/b4fe5506f262a309.mp4',
        }),
        healthClassification: 'READY' as const,
        status: 'active' as const,
        zones: [{ id: 'z1' } as any],
      },
    ];

    const part = partitionCamerasByHealth(items);
    expect(part.readyFeeds.map((c) => c.id)).toEqual(['cam-active-ok']);
    expect(part.unavailableFeeds.map((c) => c.id)).toEqual(['cam-blob-1', 'cam-blob-2', 'cam-rtsp-down']);
    expect(part.archivedOrFixtureFeeds.map((c) => c.id)).toEqual(['cam-pg-1111', 'cam-pg-2222']);

    const counters = computeFeedCounters(items);
    expect(counters).toEqual({
      activeCount: 1,
      unavailableCount: 3,
      archivedFixtureCount: 2,
      activeZonesCount: 1,
    });
  });
});

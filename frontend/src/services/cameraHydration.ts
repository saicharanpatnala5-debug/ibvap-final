import { CameraFeedItem, CameraHealthClassification } from '../types';

export interface FeedPartition {
  readyFeeds: CameraFeedItem[];
  unavailableFeeds: CameraFeedItem[];
  archivedOrFixtureFeeds: CameraFeedItem[];
}

export interface FeedCounters {
  activeCount: number;
  unavailableCount: number;
  archivedFixtureCount: number;
  activeZonesCount: number;
}

/** Returns true if a file-backed URL is a legacy temporary browser blob: URL from storage/DB. */
export function isExpiredBlobReference(url: string | undefined | null): boolean {
  return typeof url === 'string' && url.trim().toLowerCase().startsWith('blob:');
}

/** Extracts 16-hex durable media clip hash from `/api/vision/media/<hash>.ext` when present. */
export function extractDurableMediaHash(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  const m = url.match(/\/api\/vision\/media\/([a-f0-9]{16})\.[a-z0-9]+/i);
  return m ? m[1].toLowerCase() : undefined;
}

/**
 * Sanitizes and classifies a camera record hydrated from persistence (`localStorage` or Core DB).
 * Never treats a persisted browser `blob:` URL as valid active media and never classifies a genuine
 * camera as a test fixture solely from its display name.
 */
export function sanitizeHydratedCameraRecord(
  rawCam: any,
  opts?: { existing?: CameraFeedItem; hydratedFromPersistence?: boolean }
): CameraFeedItem {
  const existing = opts?.existing;
  const fromPersistence = opts?.hydratedFromPersistence ?? true;

  const rawUrl = String(rawCam?.sourceUrl || rawCam?.streamUrl || '').trim();
  const loc = String(rawCam?.location || '').trim();
  const inferredFileName =
    rawCam?.fileName ||
    existing?.fileName ||
    (loc && /\.(mp4|webm|mov|avi|mkv)$/i.test(loc) ? loc : undefined);

  const isDurableMediaUrl =
    /\/api\/vision\/media\//i.test(rawUrl) || /\.(mp4|webm|mov|m4v)(\?|$)/i.test(rawUrl);
  const inferredClipHash =
    rawCam?.clipHash || existing?.clipHash || extractDurableMediaHash(rawUrl);

  const inferredSourceType: 'file' | 'stream' =
    rawCam?.sourceType === 'file' || rawCam?.sourceType === 'stream'
      ? rawCam.sourceType
      : existing?.sourceType ||
        (loc === 'file' ||
        Boolean(inferredFileName) ||
        isExpiredBlobReference(rawUrl) ||
        isDurableMediaUrl
          ? 'file'
          : 'stream');

  const isTestFixture = Boolean(rawCam?.isTestFixture ?? existing?.isTestFixture);
  const archived = Boolean(rawCam?.archived ?? existing?.archived);
  const sourceOrigin = String(rawCam?.sourceOrigin || existing?.sourceOrigin || '').trim() || undefined;

  // Prefer in-memory durable session URL over DB row if one already replaced an expired URL
  const candidateUrl =
    existing?.sourceUrl && !isExpiredBlobReference(existing.sourceUrl) && existing.healthClassification === 'READY'
      ? existing.sourceUrl
      : rawUrl || existing?.sourceUrl || '';

  let sanitizedUrl = candidateUrl;
  let healthClassification: CameraHealthClassification | undefined = existing?.healthClassification;
  let healthReason: string | undefined = existing?.healthReason;
  let status: CameraFeedItem['status'] =
    rawCam?.status === 'OFFLINE' ? 'paused' : existing?.status || 'connecting';

  if (isTestFixture || archived) {
    if (isExpiredBlobReference(sanitizedUrl)) {
      sanitizedUrl = '';
    }
    healthClassification = 'ARCHIVED_TEST_FIXTURE';
    status = 'paused';
    healthReason = isTestFixture
      ? 'Synthetic integration test fixture preserved in database history and excluded from active Live Monitor.'
      : 'Archived from active workspace while preserving database history.';
  } else if (
    inferredSourceType === 'file' &&
    (isExpiredBlobReference(candidateUrl) || !candidateUrl || sourceOrigin === 'BROWSER_BLOB_LEGACY') &&
    !(existing && existing.hydratedFromPersistence === false && existing.healthClassification === 'READY')
  ) {
    sanitizedUrl = '';
    status = 'error';
    healthClassification = 'RELINK_REQUIRED';
    healthReason =
      'Legacy temporary browser URL expired. Original uploaded video was not stored on the server; re-upload the video file to relink durably.';
  } else if (!candidateUrl && inferredSourceType === 'stream') {
    sanitizedUrl = '';
    status = 'error';
    healthClassification = 'UNAVAILABLE';
    healthReason = 'No valid stream URL configured for this camera feed.';
  }

  return {
    id: String(rawCam.id),
    name: String(rawCam.name || existing?.name || rawCam.id),
    sourceType: inferredSourceType,
    sourceUrl: sanitizedUrl,
    clipHash: inferredClipHash,
    fileName: inferredFileName,
    fileSize: rawCam?.fileSize ?? existing?.fileSize,
    resolution: rawCam?.resolution ?? existing?.resolution,
    status,
    fps: typeof rawCam?.fps === 'number' && rawCam.fps > 0 ? rawCam.fps : existing?.fps ?? 30,
    isNightMode: rawCam?.isNightMode ?? existing?.isNightMode ?? false,
    zones: Array.isArray(rawCam?.zones) ? rawCam.zones : existing?.zones || [],
    createdAt: typeof rawCam?.createdAt === 'number' ? rawCam.createdAt : existing?.createdAt || Date.now(),
    wsUrl: rawCam?.wsUrl ?? existing?.wsUrl,
    aiSourceId: rawCam?.aiSourceId ?? existing?.aiSourceId,
    weaponDetectionEnabled: rawCam?.weaponDetectionEnabled ?? existing?.weaponDetectionEnabled,
    healthClassification,
    healthReason,
    isTestFixture,
    archived,
    sourceOrigin,
    hydratedFromPersistence: fromPersistence,
  };
}

/**
 * Probes server-side media availability (`HEAD`) for uploaded file cameras or `/api/streams/validate`
 * for live IP/RTSP streams, returning a classified `CameraFeedItem`.
 */
export async function probeCameraSource(
  cam: CameraFeedItem,
  fetchFn: typeof fetch = fetch
): Promise<CameraFeedItem> {
  if (cam.isTestFixture || cam.archived || cam.healthClassification === 'ARCHIVED_TEST_FIXTURE') {
    return {
      ...cam,
      status: 'paused',
      healthClassification: 'ARCHIVED_TEST_FIXTURE',
    };
  }

  if (cam.healthClassification === 'RELINK_REQUIRED') {
    return {
      ...cam,
      sourceUrl: '',
      status: 'error',
    };
  }

  if (!cam.sourceUrl || cam.sourceUrl.trim() === '') {
    return {
      ...cam,
      sourceUrl: '',
      status: 'error',
      healthClassification: cam.sourceType === 'file' ? 'RELINK_REQUIRED' : 'UNAVAILABLE',
      healthReason:
        cam.sourceType === 'file'
          ? 'Original video URL is missing. Re-upload the video file to relink durably.'
          : 'No stream endpoint configured.',
    };
  }

  if (isExpiredBlobReference(cam.sourceUrl)) {
    if (cam.hydratedFromPersistence === false && cam.healthClassification === 'READY') {
      return cam;
    }
    return {
      ...cam,
      sourceUrl: '',
      status: 'error',
      healthClassification: 'RELINK_REQUIRED',
      healthReason:
        'Legacy temporary browser URL expired. Original uploaded video was not stored on the server; re-upload the video file to relink durably.',
    };
  }

  if (cam.sourceType === 'file') {
    try {
      const res = await fetchFn(cam.sourceUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(3500),
      });
      if (res.ok) {
        return {
          ...cam,
          status: cam.status === 'error' || cam.status === 'connecting' ? 'active' : cam.status,
          healthClassification: 'READY',
          healthReason: undefined,
        };
      }
      return {
        ...cam,
        status: 'error',
        healthClassification: 'UNAVAILABLE',
        healthReason: `Stored media file unavailable (HTTP ${res.status} at ${cam.sourceUrl}). Re-upload footage to store durably on the server.`,
      };
    } catch (err: any) {
      return {
        ...cam,
        status: 'error',
        healthClassification: 'UNAVAILABLE',
        healthReason: `Unable to verify stored media (${cam.sourceUrl}): ${err?.message || 'connection error'}`,
      };
    }
  }

  // Stream source: probe backend RTSP/HTTP validator
  try {
    const res = await fetchFn('/api/streams/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: cam.sourceUrl }),
      signal: AbortSignal.timeout(8500),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.valid === true && data?.reachable !== false) {
      let aiSourceId = cam.aiSourceId;
      let wsUrl = cam.wsUrl;
      // Ensure backend source exists in AI-Service after reload/restart when running with real fetch
      if (!aiSourceId && fetchFn === fetch) {
        try {
          const srcForm = new FormData();
          srcForm.append('source_id', cam.id);
          srcForm.append('camera_id', cam.id);
          srcForm.append('source_type', cam.sourceUrl.toLowerCase().startsWith('rtsp://') ? 'rtsp' : 'http');
          srcForm.append('source_url', cam.sourceUrl);
          srcForm.append('loop', 'true');
          const srcRes = await fetchFn('/api/vision/sources', {
            method: 'POST',
            body: srcForm,
            signal: AbortSignal.timeout(10000),
          });
          const srcData = await srcRes.json().catch(() => ({}));
          if (srcRes.ok && srcData?.source_id) {
            aiSourceId = String(srcData.source_id);
            wsUrl = srcData.ws_url ? String(srcData.ws_url) : `/api/vision/ws/${aiSourceId}`;
          }
        } catch {
          // Non-fatal: fallback to stream state cleanly
        }
      }
      return {
        ...cam,
        aiSourceId,
        wsUrl,
        resolution:
          typeof data?.width === 'number' && typeof data?.height === 'number' && data.width > 0 && data.height > 0
            ? { width: data.width, height: data.height }
            : cam.resolution,
        status: cam.status === 'error' || cam.status === 'connecting' ? 'active' : cam.status,
        fps: typeof data?.fps === 'number' && data.fps > 0 ? data.fps : cam.fps,
        healthClassification: 'READY',
        healthReason: undefined,
      };
    }
    return {
      ...cam,
      status: 'error',
      healthClassification: 'UNAVAILABLE',
      healthReason: data?.message || `Unable to load media stream (${cam.sourceUrl}).`,
    };
  } catch (err: any) {
    return {
      ...cam,
      status: 'error',
      healthClassification: 'UNAVAILABLE',
      healthReason: `Unable to load media stream (${cam.sourceUrl}): ${err?.message || 'validator unreachable'}`,
    };
  }
}

export function isCameraUsableForActiveMonitor(cam: CameraFeedItem): boolean {
  if (!cam || cam.isTestFixture || cam.archived) return false;
  if (cam.healthClassification === 'ARCHIVED_TEST_FIXTURE') return false;
  if (cam.healthClassification === 'RELINK_REQUIRED' || cam.healthClassification === 'UNAVAILABLE') return false;
  if (!cam.sourceUrl || cam.sourceUrl.trim() === '') return false;
  if (cam.hydratedFromPersistence && isExpiredBlobReference(cam.sourceUrl)) return false;
  return cam.healthClassification === 'READY';
}

export function partitionCamerasByHealth(cameras: CameraFeedItem[]): FeedPartition {
  const readyFeeds: CameraFeedItem[] = [];
  const unavailableFeeds: CameraFeedItem[] = [];
  const archivedOrFixtureFeeds: CameraFeedItem[] = [];

  for (const cam of cameras) {
    if (cam.isTestFixture || cam.archived || cam.healthClassification === 'ARCHIVED_TEST_FIXTURE') {
      archivedOrFixtureFeeds.push(cam);
    } else if (isCameraUsableForActiveMonitor(cam)) {
      readyFeeds.push(cam);
    } else {
      unavailableFeeds.push(cam);
    }
  }

  return { readyFeeds, unavailableFeeds, archivedOrFixtureFeeds };
}

export function computeFeedCounters(cameras: CameraFeedItem[]): FeedCounters {
  const { readyFeeds, unavailableFeeds, archivedOrFixtureFeeds } = partitionCamerasByHealth(cameras);
  const activeZonesCount = readyFeeds.reduce((acc, c) => acc + (c.zones?.length || 0), 0);
  return {
    activeCount: readyFeeds.length,
    unavailableCount: unavailableFeeds.length,
    archivedFixtureCount: archivedOrFixtureFeeds.length,
    activeZonesCount,
  };
}

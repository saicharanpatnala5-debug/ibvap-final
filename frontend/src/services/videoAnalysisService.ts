/**
 * Video Pre-Analysis Service ("Analyze, then Play" Demo Mode)
 *
 * Pre-analyzes uploaded CCTV/surveillance video files in the background:
 * - Extracts detections, tracking IDs, kinematics, and ANPR per frame
 * - Caches results indexed by video timestamp
 * - Provides silky-smooth 60 FPS interpolated bounding boxes during playback
 * - Eliminates real-time inference stutter and dropped frames
 */

import { TrackedObject, BoundingBox, ObjectClass } from '../types';
import {
  getDetectionModel,
  performLadderSurveillanceInference,
  ObjectTracker,
  analyzeFrameLuminance,
} from './detectionEngine';
import { evaluateAnprDisplayDecision, extractAndReadLicensePlate, isIncompletePlateCandidate, isPlaceholderOrGarbledOcr } from './anprEngine';
import {
  entityStore,
  computeAuthoritativeSummary,
  AuthoritativeRunSummary,
  isVehicleClassName,
  hasValidStatutoryPlateSyntax,
} from './entityStore';

export interface CachedFrame {
  timestamp: number; // in seconds
  objects: TrackedObject[];
  luminance: number;
  isNight: boolean;
  plateResult?: {
    plate: string;
    confidence: number;
    cropUrl?: string;
  };
}

export interface VideoAnalysisResult {
  videoId: string;
  clipHash?: string;
  analysisId?: string;
  pipelineVersion?: string;
  duration: number;
  fps: number;
  totalFrames: number;
  frames: CachedFrame[];
  isComplete: boolean;
  discoveredPlates?: any[];
}

export interface AnalysisRunMeta {
  analysisId: string;
  cameraId: string;
  clipHash: string;
  pipelineVersion: string;
  status: 'QUEUED' | 'RUNNING' | 'INCOMPLETE' | 'COMPLETED' | 'FAILED';
}

export interface VideoJobProgressState {
  status: 'idle' | 'queued' | 'running' | 'completed' | 'failed';
  progressPct: number;
  jobId?: string;
  analysisId?: string;
  clipHash?: string;
  error?: string;
}

const DEFAULT_PIPELINE_VERSION = 'v1-yolo-anpr';
const MAX_FRAME_TIMESTAMP_GAP_SEC = 0.45;

function collectDiscoveredPlatesFromFrames(frames: any[]): any[] {
  const seen = new Map<string, any>();
  for (const f of frames) {
    for (const obj of f.objects || []) {
      if (!obj.anpr) continue;
      const decision = evaluateAnprDisplayDecision(obj.anpr);
      if (decision.displayMode === 'UNREADABLE' || !decision.rawOcrText) continue;
      const cleanText = decision.rawOcrText;
      if (isPlaceholderOrGarbledOcr(cleanText) || cleanText.length < 6) continue;
      const isIncomplete = isIncompletePlateCandidate(cleanText);
      // Skip prefix fragments with zero trailing digits (e.g. KA01MV) from discovered plate list
      if (isIncomplete && !/\d+$/.test(cleanText)) continue;
      const conf = decision.confidence;
      if (!decision.isConfirmed && !decision.isTentative && conf < 70) continue;

      const isHighConf = (decision.isConfirmed || decision.isTentative) && !isIncomplete && hasValidStatutoryPlateSyntax(cleanText);
      const key = obj.id ? `${obj.id}:${cleanText.slice(0, 4)}` : cleanText;
      const existing = seen.get(key);
      const betterRank =
        !existing ||
        (isHighConf && !existing.isValidFormat) ||
        (isHighConf === existing.isValidFormat && conf > existing.confidence);
      if (betterRank) {
        seen.set(key, {
          id: `rec-${cleanText}-${obj.id || Math.round(f.timestamp * 1000)}`,
          trackId: obj.id,
          plate: cleanText,
          plateNumber: cleanText,
          rawOcrText: cleanText,
          confidence: conf,
          status: isHighConf ? 'Valid format' : 'Candidate needs review',
          recognitionState: decision.isConfirmed ? 'CONFIRMED' : decision.isTentative ? 'TENTATIVE' : 'NEEDS_REVIEW',
          isValidFormat: isHighConf,
          isIncompleteCandidate: isIncomplete,
          formatType: obj.anpr.formatType || (isHighConf ? 'standard' : 'invalid'),
          validationStatus: isHighConf ? 'Valid format' : 'Candidate needs review',
          cropUrl: obj.anpr.plateCropDataUrl || obj.anpr.cropDataUrl,
          vehicleThumbnailUrl: obj.anpr.vehicleCropDataUrl || obj.anpr.cropDataUrl,
          stateCode: obj.anpr.stateCode,
          stateName: obj.anpr.stateName,
          rtoCode: obj.anpr.rtoCode,
          rtoOffice: obj.anpr.rtoOffice,
          objectClass: obj.class || 'car',
          videoTime: f.timestamp,
        });
      }
    }
  }
  return Array.from(seen.values());
}

class VideoAnalysisService {
  private cache: Map<string, VideoAnalysisResult> = new Map();
  private analyzingState: Map<string, boolean> = new Map();
  private progressState: Map<string, number> = new Map();
  private jobStates: Map<string, VideoJobProgressState> = new Map();
  private subscribers: Map<string, Set<() => void>> = new Map();
  private inFlightPromises: Map<string, Promise<VideoAnalysisResult>> = new Map();
  private analysisRunMeta: Map<string, AnalysisRunMeta> = new Map();

  public isAnalyzed(cameraId: string): boolean {
    const res = this.cache.get(cameraId);
    return !!res && res.isComplete && res.frames.length > 0;
  }

  public isAnalyzing(cameraId: string): boolean {
    return !!this.analyzingState.get(cameraId);
  }

  public getProgress(cameraId: string): number {
    return this.progressState.get(cameraId) || 0;
  }

  public getJobState(cameraId: string): VideoJobProgressState {
    return (
      this.jobStates.get(cameraId) || {
        status: this.isAnalyzed(cameraId) ? 'completed' : this.isAnalyzing(cameraId) ? 'running' : 'idle',
        progressPct: this.getProgress(cameraId),
      }
    );
  }

  public subscribe(cameraId: string, cb: () => void): () => void {
    let set = this.subscribers.get(cameraId);
    if (!set) {
      set = new Set();
      this.subscribers.set(cameraId, set);
    }
    set.add(cb);
    return () => {
      this.subscribers.get(cameraId)?.delete(cb);
    };
  }

  private notify(cameraId: string) {
    const subs = this.subscribers.get(cameraId);
    if (!subs) return;
    for (const cb of subs) {
      try {
        cb();
      } catch {}
    }
  }

  public getCachedAnalysis(cameraId: string): VideoAnalysisResult | undefined {
    return this.cache.get(cameraId);
  }

  public getAnalysisMeta(cameraId: string): AnalysisRunMeta | undefined {
    return this.analysisRunMeta.get(cameraId);
  }

  public clear(cameraId?: string): void {
    if (cameraId) {
      this.cache.delete(cameraId);
      this.analyzingState.delete(cameraId);
      this.progressState.delete(cameraId);
      this.jobStates.delete(cameraId);
      this.inFlightPromises.delete(cameraId);
      this.analysisRunMeta.delete(cameraId);
      this.notify(cameraId);
    } else {
      const allIds = Array.from(new Set([...this.cache.keys(), ...this.jobStates.keys(), ...this.subscribers.keys()]));
      this.cache.clear();
      this.analyzingState.clear();
      this.progressState.clear();
      this.jobStates.clear();
      this.inFlightPromises.clear();
      this.analysisRunMeta.clear();
      allIds.forEach((id) => this.notify(id));
    }
  }

  private async persistAnalysisRun(
    cameraId: string,
    cameraName: string | undefined,
    clipHash: string,
    clipName: string | undefined,
    status: 'QUEUED' | 'RUNNING' | 'INCOMPLETE' | 'COMPLETED' | 'FAILED',
    summary?: AuthoritativeRunSummary,
    analysisId?: string
  ): Promise<AnalysisRunMeta | null> {
    try {
      const res = await fetch('/api/analyses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(analysisId ? { analysisId } : {}),
          cameraId,
          cameraName: cameraName || cameraId,
          clipHash,
          clipName: clipName || clipHash,
          pipelineVersion: DEFAULT_PIPELINE_VERSION,
          status,
          totalVehicles: summary?.totalVehicles ?? 0,
          totalPedestrians: summary?.totalPedestrians ?? 0,
          movingCount: summary?.movingCount ?? 0,
          stationaryCount: summary?.stationaryCount ?? 0,
          classBreakdown: summary?.classBreakdown ?? {},
          plateObservations: summary?.plateObservations ?? [],
          eventSummary: {},
          zoneSummary: {},
          timingMetrics: summary?.timingMetrics ?? {},
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(`[VideoAnalysisService] Failed to persist analysis run (${res.status}):`, errText);
        return null;
      }
      const saved = await res.json();
      const meta: AnalysisRunMeta = {
        analysisId: saved.analysisId,
        cameraId: saved.cameraId || cameraId,
        clipHash: saved.clipHash || clipHash,
        pipelineVersion: saved.pipelineVersion || DEFAULT_PIPELINE_VERSION,
        status: saved.status || status,
      };
      this.analysisRunMeta.set(cameraId, meta);
      return meta;
    } catch (err) {
      console.error('[VideoAnalysisService] Network error persisting analysis run:', err);
      return null;
    }
  }

  /**
   * Pre-analyzes an uploaded video file by stepping through frames.
   */
  public async analyzeVideo(
    cameraId: string,
    videoSource: string | HTMLVideoElement,
    onProgress?: (progressPct: number) => void,
    onPlateDiscovered?: (plateInfo: any) => void,
    fileName?: string,
    cameraName?: string,
    options?: { clipHash?: string }
  ): Promise<VideoAnalysisResult> {
    if (this.isAnalyzed(cameraId)) {
      const cached = this.cache.get(cameraId)!;
      const uniqueMap = new Map<number | string, TrackedObject>();
      for (const f of cached.frames) {
        for (const obj of f.objects || []) {
          if (!uniqueMap.has(obj.id)) uniqueMap.set(obj.id, obj);
        }
      }
      const prevState = entityStore.getCameraState(cameraId);
      if (!prevState || prevState.cumulativeUniqueEntities.length < uniqueMap.size) {
        entityStore.setCameraState(
          cameraId,
          cameraName || fileName || cameraId,
          0,
          prevState?.visibleEntitiesNow || [],
          Array.from(uniqueMap.values()),
          {
            analysisId: cached.analysisId,
            clipHash: cached.clipHash,
            analysisStatus: cached.isComplete ? 'COMPLETED' : 'INCOMPLETE',
          }
        );
      }
      if (onProgress) onProgress(100);
      if (onPlateDiscovered && cached.discoveredPlates) {
        for (const dp of cached.discoveredPlates) {
          onPlateDiscovered({ ...dp, analysisId: cached.analysisId, cameraId });
        }
      }
      return cached;
    }

    const existingPromise = this.inFlightPromises.get(cameraId);
    if (existingPromise) {
      let unsub: (() => void) | undefined;
      if (onProgress) {
        onProgress(this.getProgress(cameraId));
        unsub = this.subscribe(cameraId, () => {
          onProgress(this.getProgress(cameraId));
        });
      }
      try {
        const res = await existingPromise;
        if (onProgress) onProgress(100);
        if (onPlateDiscovered && res.discoveredPlates) {
          for (const dp of res.discoveredPlates) {
            onPlateDiscovered({ ...dp, analysisId: res.analysisId, cameraId });
          }
        }
        return res;
      } finally {
        if (unsub) unsub();
      }
    }

    const runPromise = this.executeAnalyzeVideo(
      cameraId,
      videoSource,
      onProgress,
      onPlateDiscovered,
      fileName,
      cameraName,
      options
    ).finally(() => {
      this.inFlightPromises.delete(cameraId);
    });

    this.inFlightPromises.set(cameraId, runPromise);
    return runPromise;
  }

  private async executeAnalyzeVideo(
    cameraId: string,
    videoSource: string | HTMLVideoElement,
    onProgress?: (progressPct: number) => void,
    onPlateDiscovered?: (plateInfo: any) => void,
    fileName?: string,
    cameraName?: string,
    options?: { clipHash?: string }
  ): Promise<VideoAnalysisResult> {
    this.analyzingState.set(cameraId, true);
    this.progressState.set(cameraId, 0);
    this.jobStates.set(cameraId, { status: 'queued', progressPct: 0, clipHash: options?.clipHash });
    this.notify(cameraId);
    if (onProgress) onProgress(0);

    // 1. Authoritative non-blocking background analysis job via AI-Service
    try {
      const videoSrcUrl = typeof videoSource === 'string' ? videoSource : (videoSource.currentSrc || videoSource.src);
      let mediaUrl = videoSrcUrl && videoSrcUrl.includes('/api/vision/media/') ? videoSrcUrl : undefined;
      let clipHash = options?.clipHash;
      if (!clipHash && mediaUrl) {
        const m = mediaUrl.match(/\/api\/vision\/media\/([a-f0-9]{16})\./i);
        if (m) clipHash = m[1].toLowerCase();
      }

      // If given an ephemeral blob URL directly, promote to durable server storage first
      if (!mediaUrl && videoSrcUrl && videoSrcUrl.startsWith('blob:')) {
        try {
          const blobRes = await fetch(videoSrcUrl);
          if (blobRes.ok) {
            const videoBlob = await blobRes.blob();
            const formData = new FormData();
            formData.append('file', videoBlob, fileName || `${cameraId}.mp4`);
            const upRes = await fetch('/api/vision/media/upload', {
              method: 'POST',
              body: formData,
              signal: AbortSignal.timeout(60000),
            });
            if (upRes.ok) {
              const upJson = await upRes.json();
              mediaUrl = upJson.mediaUrl;
              clipHash = upJson.clipHash;
            }
          }
        } catch (upErr) {
          console.warn('[VideoAnalysisService] Failed promoting blob to durable media:', upErr);
        }
      }

      const resolvedPath =
        mediaUrl ||
        fileName ||
        (typeof videoSource === 'string' && !videoSource.startsWith('blob:')
          ? videoSource
          : ((videoSource as any)?.dataset?.filename || (videoSource as any)?.title));
      const videoPathArg =
        resolvedPath || (videoSrcUrl && !videoSrcUrl.startsWith('blob:') ? videoSrcUrl : undefined);

      let srvData: any = null;
      let jobAnalysisId: string | undefined;

      if (mediaUrl || clipHash || videoPathArg) {
        const startRes = await fetch('/api/vision/video/analyze/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            camera_id: cameraId,
            camera_name: cameraName || fileName || cameraId,
            media_url: mediaUrl,
            clip_hash: clipHash,
            video_path: videoPathArg,
            fileName: fileName || undefined,
            pipeline_version: DEFAULT_PIPELINE_VERSION,
            step_sec: 0.20,
          }),
          signal: AbortSignal.timeout(15000),
        });

        if (startRes.ok) {
          const startData = await startRes.json();
          if (startData?.jobId) {
            jobAnalysisId = startData.analysisId || jobAnalysisId;
            clipHash = startData.clipHash || clipHash;
            if (jobAnalysisId && clipHash) {
              this.analysisRunMeta.set(cameraId, {
                analysisId: jobAnalysisId,
                cameraId,
                clipHash,
                pipelineVersion: startData.pipelineVersion || DEFAULT_PIPELINE_VERSION,
                status: String(startData.status || 'queued').toUpperCase() as any,
              });
            }

            if (startData.status === 'completed' && startData.result) {
              srvData = startData.result;
            } else if (startData.status === 'failed') {
              throw new Error(startData.error || 'Background analysis failed');
            } else {
              this.jobStates.set(cameraId, {
                status: startData.status === 'running' ? 'running' : 'queued',
                progressPct: typeof startData.progressPct === 'number' ? startData.progressPct : 0,
                jobId: startData.jobId,
                analysisId: jobAnalysisId,
                clipHash,
              });
              this.notify(cameraId);

              // Poll non-blocking job until completion or failure (up to 16 minutes for cold CPU clips)
              const pollDeadline = Date.now() + 960000;
              while (Date.now() < pollDeadline) {
                await new Promise((r) => setTimeout(r, 350));
                const stRes = await fetch(`/api/vision/video/analyze/status/${encodeURIComponent(startData.jobId)}`, {
                  signal: AbortSignal.timeout(10000),
                });
                if (!stRes.ok) {
                  if (stRes.status === 404) {
                    throw new Error('Analysis job no longer exists');
                  }
                  continue;
                }
                const stData = await stRes.json();
                const pct = typeof stData.progressPct === 'number' ? stData.progressPct : 0;
                this.progressState.set(cameraId, pct);
                this.jobStates.set(cameraId, {
                  status: stData.status || 'running',
                  progressPct: pct,
                  jobId: startData.jobId,
                  analysisId: stData.analysisId || jobAnalysisId,
                  clipHash: stData.clipHash || clipHash,
                  error: stData.error,
                });
                if (onProgress) onProgress(pct);
                this.notify(cameraId);

                if (stData.status === 'completed') {
                  const fullRes = await fetch(
                    `/api/vision/video/analyze/status/${encodeURIComponent(startData.jobId)}?include_result=true`,
                    { signal: AbortSignal.timeout(30000) }
                  );
                  if (fullRes.ok) {
                    const fullBody = await fullRes.json();
                    srvData = fullBody.result;
                  }
                  break;
                }
                if (stData.status === 'failed') {
                  throw new Error(stData.error || 'Background video analysis job failed');
                }
              }
              if (!srvData) {
                throw new Error('Background video analysis timed out waiting for completion');
              }
            }
          }
        }
      }

      if (srvData && Array.isArray(srvData.frames) && srvData.frames.length > 0) {
        let discoveredPlates: any[] = srvData.discoveredPlates || [];
        if (discoveredPlates.length === 0) {
          discoveredPlates = collectDiscoveredPlatesFromFrames(srvData.frames);
        } else {
          discoveredPlates = discoveredPlates.map((dp: any) => {
            const clean = String(dp.plate || dp.plateNumber || dp.plateText || '')
              .toUpperCase()
              .replace(/[^A-Z0-9]/g, '');
            const conf = typeof dp.confidence === 'number' ? dp.confidence : 0;
            const valid = hasValidStatutoryPlateSyntax(clean) && conf >= 75;
            return {
              ...dp,
              isValidFormat: valid,
              formatType: valid ? (dp.formatType === 'bharat' ? 'bharat' : 'standard') : 'invalid',
              status: valid ? 'Valid format' : 'Low confidence - needs review',
              validationStatus: valid ? 'Valid format' : 'Low confidence - needs review',
            };
          });
        }

        const finalClipHash = String(srvData.videoId || clipHash || fileName || cameraId);
        const mappedFrames: CachedFrame[] = srvData.frames.map((f: any) => ({
          timestamp: f.timestamp,
          objects: f.objects || [],
          luminance: f.luminance || 100,
          isNight: Boolean(f.isNight),
          plateResult: f.plateResult,
        }));
        const duration = srvData.duration || 5.0;
        const nativeFps = typeof srvData.fps === 'number' && srvData.fps > 0 ? srvData.fps : 30;
        const summary = computeAuthoritativeSummary(mappedFrames, discoveredPlates, duration);
        const runStatus: 'COMPLETED' | 'INCOMPLETE' = srvData.isComplete !== false ? 'COMPLETED' : 'INCOMPLETE';
        const savedMeta = await this.persistAnalysisRun(
          cameraId,
          cameraName || fileName || cameraId,
          finalClipHash,
          fileName,
          runStatus,
          summary,
          jobAnalysisId
        );

        const resolvedAnalysisId = savedMeta?.analysisId || jobAnalysisId;
        const serverResult: VideoAnalysisResult = {
          videoId: finalClipHash,
          clipHash: finalClipHash,
          analysisId: resolvedAnalysisId,
          pipelineVersion: savedMeta?.pipelineVersion || DEFAULT_PIPELINE_VERSION,
          duration,
          fps: nativeFps,
          totalFrames: mappedFrames.length,
          frames: mappedFrames,
          isComplete: runStatus === 'COMPLETED',
          discoveredPlates,
        };
        this.cache.set(cameraId, serverResult);

        const uniqueMap = new Map<number | string, TrackedObject>();
        for (const f of serverResult.frames) {
          for (const obj of f.objects || []) {
            if (!uniqueMap.has(obj.id)) {
              uniqueMap.set(obj.id, obj);
            }
          }
        }
        entityStore.setCameraState(
          cameraId,
          cameraName || fileName || cameraId,
          0,
          [],
          Array.from(uniqueMap.values()),
          {
            analysisId: resolvedAnalysisId,
            clipHash: finalClipHash,
            analysisStatus: runStatus,
          }
        );
        this.analyzingState.set(cameraId, false);
        this.progressState.set(cameraId, 100);
        this.jobStates.set(cameraId, {
          status: 'completed',
          progressPct: 100,
          analysisId: resolvedAnalysisId,
          clipHash: finalClipHash,
        });
        this.notify(cameraId);
        if (onProgress) onProgress(100);
        if (onPlateDiscovered) {
          for (const dp of discoveredPlates) {
            onPlateDiscovered({ ...dp, analysisId: resolvedAnalysisId, cameraId });
          }
        }
        return serverResult;
      }
    } catch (srvErr: any) {
      const videoSrcUrl = typeof videoSource === 'string' ? videoSource : (videoSource.currentSrc || videoSource.src);
      const isFailedMedia = typeof videoSrcUrl === 'string' && videoSrcUrl.includes('/api/vision/media/');
      console.warn('[VideoAnalysisService] Server-side background analysis notice:', srvErr);
      if (isFailedMedia) {
        this.analyzingState.set(cameraId, false);
        this.jobStates.set(cameraId, {
          status: 'failed',
          progressPct: this.getProgress(cameraId),
          analysisId: this.analysisRunMeta.get(cameraId)?.analysisId,
          clipHash: options?.clipHash || this.analysisRunMeta.get(cameraId)?.clipHash,
          error: srvErr?.message || 'Background video analysis failed',
        });
        this.notify(cameraId);
        throw srvErr;
      }
    }

    // 2. Local Fallback: sample keyframes in offscreen video element
    const tracker = new ObjectTracker();
    const frames: CachedFrame[] = [];

    let video: HTMLVideoElement;
    let cleanupElement = false;

    if (typeof videoSource === 'string') {
      video = document.createElement('video');
      video.src = videoSource;
      video.muted = true;
      video.preload = 'auto';
      video.crossOrigin = 'anonymous';
      cleanupElement = true;
    } else {
      video = videoSource;
    }

    try {
      // Ensure video metadata is loaded
      if (video.readyState < 1) {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Video metadata load timeout')), 10000);
          video.onloadedmetadata = () => {
            clearTimeout(timeout);
            resolve();
          };
          video.onerror = (e) => {
            clearTimeout(timeout);
            reject(e);
          };
        });
      }

      const duration = video.duration || 5.0;
      const vW = video.videoWidth || 1280;
      const vH = video.videoHeight || 720;
      const localClipHash = `local-${(fileName || cameraId).replace(/[^a-zA-Z0-9._-]/g, '_')}-${Math.round(duration * 100)}`;

      await this.persistAnalysisRun(
        cameraId,
        cameraName || fileName || cameraId,
        localClipHash,
        fileName,
        'INCOMPLETE'
      );

      // 2. Local Fallback: sample every 0.2s (5 FPS keyframes with 60 FPS interpolation)
      const stepSec = 0.20;
      const totalSteps = Math.ceil(duration / stepSec);

      // Reusable offscreen canvas with full resolution preservation
      const canvas = document.createElement('canvas');
      canvas.width = vW;
      canvas.height = vH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      const model = await getDetectionModel();
      const localDiscoveredMap = new Map<string, any>();

      for (let i = 0; i <= totalSteps; i++) {
        const targetTime = Math.min(duration, i * stepSec);

        // Seek video to targetTime
        video.currentTime = targetTime;
        await new Promise<void>((resolve) => {
          const onSeeked = () => {
            video.removeEventListener('seeked', onSeeked);
            resolve();
          };
          video.addEventListener('seeked', onSeeked);
        });

        // Compute luminance
        let luminance = 100;
        let isNight = false;
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const lumRes = analyzeFrameLuminance(ctx, canvas.width, canvas.height);
          luminance = lumRes.averageLuminance;
          isNight = lumRes.isNight;
        }

        // Run ladder inference
        const ladderRes = await performLadderSurveillanceInference(model, video, isNight);
        const rawDets = ladderRes.detections;

        // Run multi-object tracker
        const tracked = tracker.update(rawDets, Date.now() + Math.round(targetTime * 1000));

        // ANPR pass on all vehicles (multi-vehicle support, no break)
        let plateRes: { plate: string; confidence: number; cropUrl?: string } | undefined;
        for (const trk of tracked) {
          if (isVehicleClassName(trk.class)) {
            const anpr = await extractAndReadLicensePlate(video, trk.bbox, trk.id, trk.class);
            if (anpr.isReadable && anpr.plateText && anpr.plateText !== 'Unreadable') {
              trk.anpr = anpr;
              const cleanText = anpr.plateText.replace(/[^A-Z0-9]/g, '').toUpperCase();
              if (cleanText.length >= 6 && anpr.confidence >= 50 && !cleanText.includes('UNREAD')) {
                const isHighConf = anpr.confidence >= 75 && anpr.isValidFormat;
                const key = trk.id ? String(trk.id) : cleanText;
                if (!localDiscoveredMap.has(key) || anpr.confidence > localDiscoveredMap.get(key).confidence) {
                  const discoveredRecord = {
                    id: `rec-${cleanText}-${trk.id || Math.round(targetTime * 1000)}`,
                    cameraId,
                    trackId: trk.id,
                    plate: cleanText,
                    plateNumber: cleanText,
                    confidence: anpr.confidence,
                    status: isHighConf ? 'Valid format' : 'Low confidence - needs review',
                    isValidFormat: isHighConf,
                    formatType: anpr.formatType || (isHighConf ? 'standard' : 'invalid'),
                    validationStatus: isHighConf ? 'Valid format' : 'Low confidence - needs review',
                    cropUrl: anpr.plateCropDataUrl || anpr.cropDataUrl,
                    vehicleThumbnailUrl: anpr.vehicleCropDataUrl || anpr.cropDataUrl,
                    stateCode: anpr.stateCode,
                    stateName: anpr.stateName,
                    rtoCode: anpr.rtoCode,
                    rtoOffice: anpr.rtoOffice,
                    objectClass: trk.class || 'car',
                    videoTime: targetTime,
                  };
                  localDiscoveredMap.set(key, discoveredRecord);
                  if (onPlateDiscovered) {
                    onPlateDiscovered(discoveredRecord);
                  }
                }
              }

              if (!plateRes || anpr.confidence > plateRes.confidence) {
                plateRes = {
                  plate: anpr.plateText,
                  confidence: anpr.confidence,
                  cropUrl: anpr.plateCropDataUrl || anpr.cropDataUrl,
                };
              }
            }
          }
        }

        frames.push({
          timestamp: targetTime,
          objects: tracked,
          luminance,
          isNight,
          plateResult: plateRes,
        });

        const pct = Math.min(100, Math.round(((i + 1) / (totalSteps + 1)) * 100));
        this.progressState.set(cameraId, pct);
        if (onProgress) {
          onProgress(pct);
        }
      }

      const localDiscovered = Array.from(localDiscoveredMap.values());
      const localSummary = computeAuthoritativeSummary(frames, localDiscovered, duration);
      const savedMeta = await this.persistAnalysisRun(
        cameraId,
        cameraName || fileName || cameraId,
        localClipHash,
        fileName,
        'COMPLETED',
        localSummary
      );

      const result: VideoAnalysisResult = {
        videoId: localClipHash,
        clipHash: localClipHash,
        analysisId: savedMeta?.analysisId,
        pipelineVersion: savedMeta?.pipelineVersion || DEFAULT_PIPELINE_VERSION,
        duration,
        fps: 10,
        totalFrames: frames.length,
        frames,
        discoveredPlates: localDiscovered,
        isComplete: true,
      };

      const uniqueMap = new Map<number | string, TrackedObject>();
      for (const f of frames) {
        for (const obj of f.objects || []) {
          if (!uniqueMap.has(obj.id)) {
            uniqueMap.set(obj.id, obj);
          }
        }
      }
      entityStore.setCameraState(
        cameraId,
        cameraName || fileName || cameraId,
        0,
        [],
        Array.from(uniqueMap.values()),
        {
          analysisId: savedMeta?.analysisId,
          clipHash: localClipHash,
          analysisStatus: 'COMPLETED',
        }
      );

      this.cache.set(cameraId, result);
      this.analyzingState.set(cameraId, false);
      this.progressState.set(cameraId, 100);
      this.jobStates.set(cameraId, {
        status: 'completed',
        progressPct: 100,
        analysisId: savedMeta?.analysisId,
        clipHash: localClipHash,
      });
      this.notify(cameraId);

      return result;
    } catch (err: any) {
      this.analyzingState.set(cameraId, false);
      this.jobStates.set(cameraId, {
        status: 'failed',
        progressPct: this.getProgress(cameraId),
        analysisId: this.analysisRunMeta.get(cameraId)?.analysisId,
        clipHash: this.analysisRunMeta.get(cameraId)?.clipHash,
        error: err?.message || 'Local video analysis failed',
      });
      this.notify(cameraId);
      const existingMeta = this.analysisRunMeta.get(cameraId);
      if (existingMeta) {
        await this.persistAnalysisRun(
          cameraId,
          cameraName || fileName || cameraId,
          existingMeta.clipHash,
          fileName,
          'FAILED',
          undefined,
          existingMeta.analysisId
        );
      }
      throw err;
    } finally {
      if (cleanupElement && video.parentNode) {
        video.parentNode.removeChild(video);
      }
    }
  }

  /**
   * Retrieves tracked objects strictly belonging to the matching playback timestamp window.
   * Returns empty array when detections do not yet exist for currentTime so stale boxes never appear.
   */
  public getDetectionsAtTime(videoId: string, currentTime: number): TrackedObject[] {
    const analysis = this.cache.get(videoId);
    if (!analysis || analysis.frames.length === 0 || !Number.isFinite(currentTime)) {
      return [];
    }

    const frames = analysis.frames;

    // Binary search for nearest frame index
    let low = 0;
    let high = frames.length - 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (frames[mid].timestamp < currentTime) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const idx1 = Math.max(0, Math.min(frames.length - 1, low - 1));
    const idx2 = Math.max(0, Math.min(frames.length - 1, low));

    const f1 = frames[idx1];
    const f2 = frames[idx2];
    const d1 = Math.abs(currentTime - f1.timestamp);
    const d2 = Math.abs(currentTime - f2.timestamp);

    if (Math.min(d1, d2) > MAX_FRAME_TIMESTAMP_GAP_SEC) {
      return [];
    }

    if (idx1 === idx2 || f1.timestamp === f2.timestamp || Math.abs(f2.timestamp - f1.timestamp) > MAX_FRAME_TIMESTAMP_GAP_SEC * 2) {
      return d1 <= d2 ? f1.objects : f2.objects;
    }

    // Fraction between f1 and f2
    const alpha = Math.max(0, Math.min(1, (currentTime - f1.timestamp) / (f2.timestamp - f1.timestamp)));

    // Interpolate bounding boxes of tracks appearing in both frames
    const f2Map = new Map<number, TrackedObject>();
    for (const obj of f2.objects) {
      f2Map.set(obj.id, obj);
    }

    const interpolated: TrackedObject[] = [];

    for (const obj1 of f1.objects) {
      const obj2 = f2Map.get(obj1.id);
      if (obj2) {
        // Interpolate bbox coordinates
        const interpBox: BoundingBox = {
          x: obj1.bbox.x + (obj2.bbox.x - obj1.bbox.x) * alpha,
          y: obj1.bbox.y + (obj2.bbox.y - obj1.bbox.y) * alpha,
          width: obj1.bbox.width + (obj2.bbox.width - obj1.bbox.width) * alpha,
          height: obj1.bbox.height + (obj2.bbox.height - obj1.bbox.height) * alpha,
        };

        interpolated.push({
          ...obj2,
          bbox: interpBox,
          lastSeenTimestamp: Date.now(),
        });
        f2Map.delete(obj1.id);
      } else if (alpha < 0.4) {
        // Track fading out
        interpolated.push(obj1);
      }
    }

    // New tracks appearing in f2
    if (alpha > 0.6) {
      for (const obj2 of f2Map.values()) {
        interpolated.push(obj2);
      }
    }

    return interpolated;
  }
}

export const videoAnalysisService = new VideoAnalysisService();

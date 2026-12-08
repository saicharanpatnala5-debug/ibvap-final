import { AIChatMessage, CameraFeedItem } from '../types';

export type CopilotQueryIntent =
  | 'timestamp'
  | 'follow_up_correction'
  | 'whole_clip'
  | 'current_frame'
  | 'general_telemetry';

export interface ParsedTimestampMatch {
  timestampSec: number;
  rawMatch: string;
}

export interface CopilotQueryClassification {
  intent: CopilotQueryIntent;
  requestedTimestampSec: number | null;
  isCorrection: boolean;
}

export function parseRequestedTimestamp(query: string): ParsedTimestampMatch | null {
  const q = String(query || '').trim();
  if (!q) return null;

  const colonRegex = /(?:^|[\s(,])(?:at\s+|around\s+|near\s+|timestamp\s+|time\s+|frame\s+)?(-?\d{1,2}):(\d{2}(?:\.\d+)?)(?=\s*(?:s|sec|seconds?)?\b|[?.!,)\]]|$)/i;
  const colonMatch = q.match(colonRegex);
  if (colonMatch) {
    const mins = parseInt(colonMatch[1], 10);
    const secs = parseFloat(colonMatch[2]);
    if (Number.isFinite(mins) && Number.isFinite(secs) && secs >= 0 && secs < 60) {
      const sign = mins < 0 || colonMatch[1].startsWith('-') ? -1 : 1;
      const total = sign * (Math.abs(mins) * 60 + secs);
      return { timestampSec: Math.round(total * 100) / 100, rawMatch: colonMatch[0].trim() };
    }
  }

  const secRegex = /(?:^|[\s(,])(?:at\s+|around\s+|near\s+|timestamp\s+|time\s+|frame\s+)?(-?\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)(?=\b|[?.!,)\]]|$)/i;
  const secMatch = q.match(secRegex);
  if (secMatch) {
    const val = parseFloat(secMatch[1]);
    if (Number.isFinite(val)) {
      return { timestampSec: Math.round(val * 100) / 100, rawMatch: secMatch[0].trim() };
    }
  }

  const explicitKeyRegex = /\b(?:timestamp|time|t\s*=)\s*(-?\d+(?:\.\d+)?)(?=\b|[?.!,)\]]|$)/i;
  const keyMatch = q.match(explicitKeyRegex);
  if (keyMatch) {
    const val = parseFloat(keyMatch[1]);
    if (Number.isFinite(val)) {
      return { timestampSec: Math.round(val * 100) / 100, rawMatch: keyMatch[0].trim() };
    }
  }

  return null;
}

export function isFollowUpCorrection(query: string): boolean {
  const q = String(query || '').trim();
  if (!q) return false;
  if (
    /\b(this is not accurate|not accurate|inaccurate|that(?:'s| is) wrong|wrong information|false information|you got (?:it|that|the counts?) wrong|wrong count|not what i see|incorrect information|that is incorrect|bad count|you hallucinated|hallucinating|did not happen|those numbers are wrong|counts? (?:are|seem) wrong)\b/i.test(
      q
    )
  ) {
    return true;
  }
  return /^\s*(?:no[,.]?\s*)?(?:wrong|incorrect|inaccurate|not\s+accurate|false|mistake)[.!?\s]*$/i.test(q);
}

export function isWholeClipQuestion(query: string): boolean {
  const q = String(query || '').trim();
  if (!q) return false;
  return /\b(whole\s+(?:clip|video|scene|footage|recording)|entire\s+(?:clip|video|scene|footage|recording)|full\s+(?:clip|video|footage)|overall\s+summary|throughout\s+(?:the\s+)?(?:clip|video)|how\s+many\s+(?:vehicles?|cars?|trucks?|buses?|two-?wheelers?|motorcycles?|pedestrians?|people|persons?|tracks?)\b.*\b(?:detected|tracked|seen|total|across|clip|video)\b|total\s+(?:vehicles?|pedestrians?|tracks?)|summarize\s+(?:the\s+)?(?:clip|video|scene|footage)|explain\s+the\s+whole)\b/i.test(
    q
  );
}

export function isCurrentFrameQuestion(query: string): boolean {
  const q = String(query || '').trim();
  if (!q) return false;
  return /\b(current\s+(?:camera\s+)?frame|this\s+frame|right\s+now|visible\s+(?:in\s+(?:the\s+)?(?:current\s+)?frame|now)|what\s+(?:can\s+you|do\s+you)\s+see|describe\s+what\s+is\s+visible|what(?:'s| is)\s+visible|currently\s+visible)\b/i.test(
    q
  );
}

export function classifyCopilotQuery(query: string): CopilotQueryClassification {
  const tsMatch = parseRequestedTimestamp(query);
  const correction = isFollowUpCorrection(query);
  if (tsMatch !== null) {
    return {
      intent: 'timestamp',
      requestedTimestampSec: tsMatch.timestampSec,
      isCorrection: correction,
    };
  }
  if (correction) {
    return {
      intent: 'follow_up_correction',
      requestedTimestampSec: null,
      isCorrection: true,
    };
  }
  if (isWholeClipQuestion(query)) {
    return {
      intent: 'whole_clip',
      requestedTimestampSec: null,
      isCorrection: false,
    };
  }
  if (isCurrentFrameQuestion(query)) {
    return {
      intent: 'current_frame',
      requestedTimestampSec: null,
      isCorrection: false,
    };
  }
  return {
    intent: 'general_telemetry',
    requestedTimestampSec: null,
    isCorrection: false,
  };
}

export function isWelcomeChatMessage(msg?: Pick<AIChatMessage, 'id' | 'isWelcome'> | null): boolean {
  if (!msg) return false;
  return Boolean(msg.isWelcome) || msg.id === 'welcome-msg' || String(msg.id || '').startsWith('welcome-');
}

export function buildClipChatScopeKey(camera?: CameraFeedItem | null, analysisId?: string | null): string {
  if (!camera) return 'global';
  const clipPart = camera.clipHash || camera.fileName || camera.name || 'clip';
  return analysisId ? `${camera.id}_${clipPart}_${analysisId}` : `${camera.id}_${clipPart}`;
}

export interface TimestampFrameExtractionResult {
  ok: boolean;
  outOfRange?: boolean;
  durationSec?: number;
  frameBase64?: string;
  actualTimeSec?: number;
  reason?: string;
}

export async function extractDetachedVideoFrameAtTime(
  sourceUrl: string,
  targetSec: number,
  timeoutMs = 4500
): Promise<TimestampFrameExtractionResult> {
  if (typeof document === 'undefined' || !sourceUrl || sourceUrl.startsWith('rtsp')) {
    return { ok: false, reason: 'Offscreen video decoder unavailable for this stream.' };
  }
  if (!Number.isFinite(targetSec)) {
    return { ok: false, outOfRange: true, reason: 'Requested timestamp is invalid.' };
  }

  return new Promise<TimestampFrameExtractionResult>((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';

    let settled = false;
    const finish = (res: TimestampFrameExtractionResult) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onseeked = null;
      video.onerror = null;
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
      resolve(res);
    };

    const timer = window.setTimeout(() => {
      finish({ ok: false, reason: `Timed out extracting frame at ${targetSec.toFixed(1)}s.` });
    }, timeoutMs);

    video.onerror = () => {
      finish({ ok: false, reason: 'Failed to load media in isolated frame extractor.' });
    };

    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (targetSec < 0 || (dur > 0 && targetSec > dur + 0.5)) {
        finish({
          ok: false,
          outOfRange: true,
          durationSec: dur > 0 ? Math.round(dur * 100) / 100 : undefined,
          reason: `Requested timestamp ${targetSec.toFixed(1)}s is outside clip duration (0.0s–${dur.toFixed(1)}s).`,
        });
        return;
      }
      const clamped = dur > 0 ? Math.min(Math.max(0, targetSec), Math.max(0, dur - 0.05)) : Math.max(0, targetSec);
      try {
        video.currentTime = clamped;
      } catch {
        finish({ ok: false, reason: `Unable to seek isolated decoder to ${targetSec.toFixed(1)}s.` });
      }
    };

    video.onseeked = () => {
      try {
        const w = video.videoWidth || 640;
        const h = video.videoHeight || 360;
        if (w <= 0 || h <= 0) {
          finish({ ok: false, reason: 'Decoded frame has zero dimensions.' });
          return;
        }
        const scale = Math.max(w, h) > 1280 ? 1280 / Math.max(w, h) : 1;
        const tw = Math.max(1, Math.round(w * scale));
        const th = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish({ ok: false, reason: 'Failed to create 2D canvas context.' });
          return;
        }
        ctx.drawImage(video, 0, 0, tw, th);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        finish({
          ok: true,
          frameBase64: dataUrl,
          actualTimeSec: Math.round((video.currentTime || targetSec) * 100) / 100,
          durationSec: Number.isFinite(video.duration) ? Math.round(video.duration * 100) / 100 : undefined,
        });
      } catch {
        finish({ ok: false, reason: 'Canvas export failed during isolated frame capture.' });
      }
    };

    video.src = sourceUrl;
  });
}

export async function extractFrameForTimestampNonDisruptive(opts: {
  sourceUrl?: string;
  clipHash?: string;
  targetSec: number;
  knownDurationSec?: number;
}): Promise<TimestampFrameExtractionResult> {
  const { sourceUrl, clipHash, targetSec, knownDurationSec } = opts;

  if (!Number.isFinite(targetSec) || targetSec < 0 || (knownDurationSec && knownDurationSec > 0 && targetSec > knownDurationSec + 0.5)) {
    return {
      ok: false,
      outOfRange: true,
      durationSec: knownDurationSec,
      reason:
        knownDurationSec && knownDurationSec > 0
          ? `Requested timestamp ${targetSec.toFixed(1)}s is outside clip duration (0.0s–${knownDurationSec.toFixed(1)}s).`
          : `Requested timestamp ${targetSec.toFixed(1)}s is invalid.`,
    };
  }

  const mediaMatch = sourceUrl?.match(/\/api\/vision\/media\/([a-f0-9]{16}(?:\.[a-z0-9]+)?)/i);
  const mediaRef = mediaMatch?.[1] || (clipHash && /^[a-f0-9]{16}$/i.test(clipHash) ? clipHash : undefined);

  if (mediaRef && typeof fetch === 'function') {
    try {
      const res = await fetch(
        `/api/vision/media/${encodeURIComponent(mediaRef)}/frame?t=${encodeURIComponent(targetSec.toFixed(2))}`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (res.status === 400) {
        const err = await res.json().catch(() => ({}));
        return {
          ok: false,
          outOfRange: true,
          durationSec: knownDurationSec,
          reason: err?.detail || `Requested timestamp ${targetSec.toFixed(1)}s is outside clip duration.`,
        };
      }
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (json?.frameBase64 && typeof json.actualTimeSec === 'number') {
          return {
            ok: true,
            frameBase64: json.frameBase64,
            actualTimeSec: json.actualTimeSec,
            durationSec: typeof json.durationSec === 'number' ? json.durationSec : knownDurationSec,
          };
        }
      }
    } catch {
      // Fall back cleanly to detached browser video decoder below
    }
  }

  if (sourceUrl && !sourceUrl.startsWith('rtsp')) {
    return await extractDetachedVideoFrameAtTime(sourceUrl, targetSec);
  }

  return { ok: false, reason: 'No decodable media source available for timestamp extraction.' };
}

export async function sampleWholeClipFramesNonDisruptive(opts: {
  sourceUrl?: string;
  clipHash?: string;
  durationSec?: number;
}): Promise<Array<{ timestampSec: number; frameBase64: string }>> {
  const dur = opts.durationSec && opts.durationSec > 0 ? opts.durationSec : 0;
  if (dur <= 1.0) return [];
  const targets = [
    Math.max(0.2, Math.round(dur * 0.15 * 10) / 10),
    Math.round(dur * 0.5 * 10) / 10,
    Math.min(dur - 0.3, Math.round(dur * 0.85 * 10) / 10),
  ];
  const uniqueTargets = Array.from(new Set(targets));
  const results = await Promise.all(
    uniqueTargets.map((t) =>
      extractFrameForTimestampNonDisruptive({
        sourceUrl: opts.sourceUrl,
        clipHash: opts.clipHash,
        targetSec: t,
        knownDurationSec: dur,
      })
    )
  );
  return results
    .filter((r) => r.ok && r.frameBase64 && typeof r.actualTimeSec === 'number')
    .map((r) => ({ timestampSec: r.actualTimeSec!, frameBase64: r.frameBase64! }));
}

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

  // 1. Colon timestamp: "at 00:10", "scene at 0:05.5", "00:12" (avoid HH:MM:SS or URLs)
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

  // 2. Explicit unit seconds: "at 10 seconds", "at 5.5s", "12 seconds", "5.5 sec", "-2s"
  const secRegex = /(?:^|[\s(,])(?:at\s+|around\s+|near\s+|timestamp\s+|time\s+|frame\s+)?(-?\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)(?=\b|[?.!,)\]]|$)/i;
  const secMatch = q.match(secRegex);
  if (secMatch) {
    const val = parseFloat(secMatch[1]);
    if (Number.isFinite(val)) {
      return { timestampSec: Math.round(val * 100) / 100, rawMatch: secMatch[0].trim() };
    }
  }

  // 3. Explicit "timestamp 10" / "at t=10" / "t=5.5"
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

export function findNearestTimelineFrame(
  frames: any[],
  targetSec: number,
  maxToleranceSec: number
): { frame: any; distanceSec: number } | null {
  if (!Array.isArray(frames) || frames.length === 0 || !Number.isFinite(targetSec)) {
    return null;
  }
  let bestFrame: any = null;
  let bestDist = Infinity;
  for (const f of frames) {
    const ts = typeof f?.timestamp === 'number' ? f.timestamp : typeof f?.videoTime === 'number' ? f.videoTime : null;
    if (ts === null || !Number.isFinite(ts)) continue;
    const d = Math.abs(ts - targetSec);
    if (d < bestDist) {
      bestDist = d;
      bestFrame = f;
    }
  }
  if (!bestFrame || bestDist > maxToleranceSec) {
    return null;
  }
  return { frame: bestFrame, distanceSec: Math.round(bestDist * 1000) / 1000 };
}

export function buildClipTimelineDigest(frames: any[], maxSamples = 5): Array<{
  timestampSec: number;
  objectCount: number;
  vehicles: number;
  pedestrians: number;
  trackIds: Array<number | string>;
  plates: string[];
}> {
  if (!Array.isArray(frames) || frames.length === 0) return [];
  const step = Math.max(1, Math.floor(frames.length / Math.max(1, maxSamples)));
  const selected: any[] = [];
  for (let i = 0; i < frames.length && selected.length < maxSamples; i += step) {
    selected.push(frames[i]);
  }
  const last = frames[frames.length - 1];
  if (selected[selected.length - 1] !== last && selected.length < maxSamples) {
    selected.push(last);
  }
  return selected.map((f) => {
    const objs = Array.isArray(f?.objects) ? f.objects : [];
    let vehicles = 0;
    let pedestrians = 0;
    const trackIds: Array<number | string> = [];
    const plates: string[] = [];
    for (const o of objs) {
      if (o?.id !== undefined && o?.id !== null) trackIds.push(o.id);
      const cls = String(o?.class || '').toLowerCase();
      if (cls === 'person' || cls === 'pedestrian' || cls === 'rider') pedestrians++;
      else vehicles++;
      const p = o?.anpr?.isReadable && o?.anpr?.plateText ? String(o.anpr.plateText).trim() : '';
      if (p && !p.includes('UNREAD') && !plates.includes(p)) plates.push(p);
    }
    const ts = typeof f?.timestamp === 'number' ? f.timestamp : Number(f?.videoTime || 0);
    return {
      timestampSec: Math.round(ts * 100) / 100,
      objectCount: objs.length,
      vehicles,
      pedestrians,
      trackIds: trackIds.slice(0, 12),
      plates,
    };
  });
}

export function extractCitedTrackIds(text: string): number[] {
  const s = String(text || '');
  const found = new Set<number>();
  const patterns = [
    /\bTrack\s*#?\s*(\d+)\b/gi,
    /(?:^|[\s(\[,])#(\d+)\b/g,
  ];
  for (const rx of patterns) {
    let m: RegExpExecArray | null;
    while ((m = rx.exec(s)) !== null) {
      const id = parseInt(m[1], 10);
      if (Number.isFinite(id) && id >= 0 && id < 100000) {
        found.add(id);
      }
    }
  }
  return Array.from(found);
}

export function verifyCopilotTrackReferences(
  replyText: string,
  frameTrackIds: Set<number>,
  clipTrackIds: Set<number>
): { unverifiedTrackIds: number[]; outOfFrameTrackIds: number[] } {
  const cited = extractCitedTrackIds(replyText);
  const unverifiedTrackIds: number[] = [];
  const outOfFrameTrackIds: number[] = [];
  for (const id of cited) {
    if (clipTrackIds.size > 0 && !clipTrackIds.has(id)) {
      unverifiedTrackIds.push(id);
    } else if (frameTrackIds.size > 0 && !frameTrackIds.has(id)) {
      outOfFrameTrackIds.push(id);
    }
  }
  return { unverifiedTrackIds, outOfFrameTrackIds };
}

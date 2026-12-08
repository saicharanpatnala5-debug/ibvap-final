import { TrackedObject } from '../types';
import { isIncompletePlateCandidate, isPlaceholderOrGarbledOcr } from './anprEngine';

export interface EntityClassCounts {
  pedestrians: number;
  cars: number;
  autoRickshaws: number;
  twoWheelers: number;
  trucksBuses: number;
  totalVehicles: number;
  totalEntities: number;
}

export function computeEntityCounts(entities: TrackedObject[]): EntityClassCounts {
  let pedestrians = 0;
  let cars = 0;
  let autoRickshaws = 0;
  let twoWheelers = 0;
  let trucksBuses = 0;

  for (const ent of entities) {
    const cls = (ent.class || '').toLowerCase();
    if (cls === 'person' || cls === 'pedestrian' || cls === 'rider') {
      pedestrians++;
    } else if (cls === 'car' || cls === 'van' || cls === 'suv' || cls === 'vehicle') {
      cars++;
    } else if (
      cls === 'auto-rickshaw' ||
      cls === 'auto_rickshaw' ||
      cls === 'three-wheeler' ||
      cls === 'three_wheeler'
    ) {
      autoRickshaws++;
    } else if (
      cls === 'motorcycle' ||
      cls === 'bicycle' ||
      cls === 'two-wheeler' ||
      cls === 'two_wheeler'
    ) {
      twoWheelers++;
    } else if (cls === 'truck' || cls === 'bus' || cls === 'truck/bus' || cls === 'truck_bus') {
      trucksBuses++;
    }
  }

  const totalVehicles = cars + autoRickshaws + twoWheelers + trucksBuses;
  const totalEntities = pedestrians + totalVehicles;

  return {
    pedestrians,
    cars,
    autoRickshaws,
    twoWheelers,
    trucksBuses,
    totalVehicles,
    totalEntities,
  };
}

export interface AuthoritativeRunSummary {
  totalVehicles: number;
  totalPedestrians: number;
  movingCount: number;
  stationaryCount: number;
  classBreakdown: Record<string, number>;
  plateObservations: Array<Record<string, any>>;
  timingMetrics: {
    durationSec: number;
    totalFrames: number;
  };
}

export function isVehicleClassName(rawClass?: string): boolean {
  const cls = (rawClass || '').toLowerCase().trim();
  if (!cls || cls === 'person' || cls === 'pedestrian' || cls === 'rider') return false;
  return [
    'car', 'van', 'suv', 'vehicle',
    'auto-rickshaw', 'auto_rickshaw', 'three-wheeler', 'three_wheeler',
    'motorcycle', 'bicycle', 'two-wheeler', 'two_wheeler',
    'truck', 'bus', 'truck/bus', 'truck_bus',
  ].includes(cls);
}

export function hasValidStatutoryPlateSyntax(cleanPlate: string): boolean {
  const clean = (cleanPlate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (
    /^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{3,4}$/.test(clean) ||
    /^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/.test(clean)
  );
}

export function computeAuthoritativeSummary(
  frames: Array<{ timestamp: number; objects?: any[] }>,
  discoveredPlates: any[] = [],
  durationSec = 0
): AuthoritativeRunSummary {
  const uniqueMap = new Map<string | number, any>();
  const trackKinematics = new Map<string | number, {
    firstX: number;
    firstY: number;
    maxDisp: number;
    movingFlag: boolean;
    isVehicle: boolean;
  }>();

  for (const f of frames || []) {
    for (const obj of f.objects || []) {
      const id = obj?.id;
      if (id === undefined || id === null) continue;
      if (!uniqueMap.has(id)) {
        uniqueMap.set(id, obj);
      }
      const bbox = obj.bbox || {};
      const cx = (bbox.x || 0) + (bbox.width || 0) / 2;
      const cy = (bbox.y || 0) + (bbox.height || 0) / 2;
      const existing = trackKinematics.get(id);
      if (!existing) {
        trackKinematics.set(id, {
          firstX: cx,
          firstY: cy,
          maxDisp: 0,
          movingFlag: Boolean(obj.isMoving || (typeof obj.speed === 'number' && obj.speed > 1.5)),
          isVehicle: isVehicleClassName(obj.class),
        });
      } else {
        const disp = Math.hypot(cx - existing.firstX, cy - existing.firstY);
        if (disp > existing.maxDisp) existing.maxDisp = disp;
        if (obj.isMoving || (typeof obj.speed === 'number' && obj.speed > 1.5)) {
          existing.movingFlag = true;
        }
      }
    }
  }

  const uniqueEntities = Array.from(uniqueMap.values());
  const counts = computeEntityCounts(uniqueEntities);

  let movingCount = 0;
  let stationaryCount = 0;
  for (const k of trackKinematics.values()) {
    if (!k.isVehicle) continue;
    if (k.movingFlag || k.maxDisp > 0.015) {
      movingCount++;
    } else {
      stationaryCount++;
    }
  }

  const normalizedPlates = (discoveredPlates || [])
    .map((dp: any) => {
      const clean = String(dp.plate || dp.plateNumber || dp.plateText || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
      if (!clean || isPlaceholderOrGarbledOcr(clean) || clean.length < 6) {
        return null;
      }
      const isIncomplete = Boolean(dp.isIncompleteCandidate) || isIncompletePlateCandidate(clean);
      if (isIncomplete && !/\d+$/.test(clean)) {
        return null;
      }
      const conf = typeof dp.confidence === 'number' ? dp.confidence : 0;
      const isStatutoryValid = hasValidStatutoryPlateSyntax(clean) && !isIncomplete && conf >= 80;
      return {
        plate: clean,
        rawOcrText: dp.rawOcrText || clean,
        confidence: conf,
        trackId: dp.trackId,
        videoTime: dp.videoTime ?? dp.timestamp,
        recognitionState: isStatutoryValid ? 'CONFIRMED' : 'NEEDS_REVIEW',
        validationStatus: isStatutoryValid ? 'Valid format' : 'Candidate needs review',
        formatType: isStatutoryValid ? (dp.formatType === 'bharat' ? 'bharat' : 'standard') : 'invalid',
        isValidFormat: isStatutoryValid,
        isIncompleteCandidate: isIncomplete,
        objectClass: dp.objectClass || dp.vehicleClass || 'car',
        vehicleColor: dp.vehicleColor,
      };
    })
    .filter(Boolean) as Array<Record<string, any>>;

  return {
    totalVehicles: counts.totalVehicles,
    totalPedestrians: counts.pedestrians,
    movingCount,
    stationaryCount,
    classBreakdown: {
      car: counts.cars,
      two_wheeler: counts.twoWheelers,
      auto_rickshaw: counts.autoRickshaws,
      truck_bus: counts.trucksBuses,
      pedestrian: counts.pedestrians,
      totalTracks: counts.totalEntities,
    },
    plateObservations: normalizedPlates,
    timingMetrics: {
      durationSec: Math.round(durationSec * 100) / 100,
      totalFrames: (frames || []).length,
    },
  };
}

export interface SharedCameraEntityState {
  cameraId: string;
  cameraName: string;
  videoTime: number;
  timestamp: number;
  visibleEntitiesNow: TrackedObject[];
  visibleCountsNow: EntityClassCounts;
  cumulativeUniqueEntities: TrackedObject[];
  cumulativeCounts: EntityClassCounts;
  analysisId?: string;
  clipHash?: string;
  analysisStatus?: 'INCOMPLETE' | 'COMPLETED' | 'FAILED';
}

class EntityStore {
  private states = new Map<string, SharedCameraEntityState>();
  private listeners = new Set<() => void>();

  public setCameraState(
    cameraId: string,
    cameraName: string,
    videoTime: number,
    visibleNow: TrackedObject[],
    cumulativeUnique: TrackedObject[],
    meta?: {
      analysisId?: string;
      clipHash?: string;
      analysisStatus?: 'INCOMPLETE' | 'COMPLETED' | 'FAILED';
    }
  ) {
    const prev = this.states.get(cameraId);
    const preserveCompleted =
      prev?.analysisStatus === 'COMPLETED' &&
      (!meta?.analysisStatus || meta.analysisStatus === 'COMPLETED') &&
      cumulativeUnique.length < prev.cumulativeUniqueEntities.length;
    const finalCumulative = preserveCompleted ? prev.cumulativeUniqueEntities : cumulativeUnique;
    const visibleCountsNow = computeEntityCounts(visibleNow);
    const cumulativeCounts = computeEntityCounts(finalCumulative);

    this.states.set(cameraId, {
      cameraId,
      cameraName,
      videoTime,
      timestamp: Date.now(),
      visibleEntitiesNow: visibleNow,
      visibleCountsNow,
      cumulativeUniqueEntities: finalCumulative,
      cumulativeCounts,
      analysisId: meta?.analysisId ?? prev?.analysisId,
      clipHash: meta?.clipHash ?? prev?.clipHash,
      analysisStatus: meta?.analysisStatus ?? prev?.analysisStatus,
    });

    this.notify();
  }

  public getCameraState(cameraId?: string): SharedCameraEntityState | null {
    if (cameraId) {
      return this.states.get(cameraId) || null;
    }
    const first = this.states.values().next();
    return first.done ? null : first.value;
  }

  public getAllStates(): SharedCameraEntityState[] {
    return Array.from(this.states.values());
  }

  public clearCamera(cameraId: string) {
    this.states.delete(cameraId);
    this.notify();
  }

  public clearAll() {
    this.states.clear();
    this.notify();
  }

  public subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private notify() {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
  }
}

export const entityStore = new EntityStore();

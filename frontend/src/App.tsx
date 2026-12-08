import React, { useState, useEffect } from 'react';
import {
  AccessibilitySettings,
  AlertAuditEntry,
  AlertIncident,
  CameraFeedItem,
  PlateStatus,
  PlateRegistryRecord,
  VirtualZone,
} from './types';
import { Navbar, ActiveTab } from './components/Navbar';
import { CameraGrid } from './components/CameraGrid';
import { AlertsPanel } from './components/AlertsPanel';
import { SearchLogView } from './components/SearchLogView';
import { TopologyView } from './components/TopologyView';
import { AddCameraModal } from './components/AddCameraModal';
import { AccessibilityModal } from './components/AccessibilityModal';
import { PlateDossierModal } from './components/PlateDossierModal';
import { InvestigationModal } from './components/InvestigationModal';
import { AICommandCenter } from './components/AICommandCenter';
import { CommandBar } from './components/CommandBar';
import { FootageIntelligenceView } from './components/FootageIntelligence/FootageIntelligenceView';
import { ANPRRegistryView } from './components/ANPRRegistryView';
import {
  lookupVehicleDossier,
  determinePlateStatus,
  isIncompletePlateCandidate,
  isPlaceholderOrGarbledOcr,
} from './services/anprEngine';
import { videoAnalysisService } from './services/videoAnalysisService';
import { entityStore, hasValidStatutoryPlateSyntax } from './services/entityStore';
import {
  sanitizeHydratedCameraRecord,
  probeCameraSource,
  partitionCamerasByHealth,
  computeFeedCounters,
  isCameraUsableForActiveMonitor,
} from './services/cameraHydration';
import {
  loadStoredCameras,
  saveStoredCameras,
  loadStoredAlerts,
  saveStoredAlerts,
  loadStoredPlateRecords,
  saveStoredPlateRecords,
  loadStoredEventLog,
  appendStoredEvent,
  clearStoredPlatformData,
  cleanCameraName,
  disambiguateCameraName,
  PlatformEventLogEntry,
} from './services/storageService';

export default function App() {
  const showTopology = import.meta.env.VITE_ENABLE_TOPOLOGY_LABS === 'true';

  // Navigation
  const [activeTab, setActiveTab] = useState<ActiveTab>('monitoring');

  // Cameras - Persisted in storage
  const [cameras, setCameras] = useState<CameraFeedItem[]>(() => loadStoredCameras());
  const camerasRef = React.useRef<CameraFeedItem[]>(cameras);
  useEffect(() => {
    camerasRef.current = cameras;
  }, [cameras]);

  // Real-time Alerts - Persisted in storage (strictly scoped to active cameras)
  const [alerts, setAlerts] = useState<AlertIncident[]>(() => {
    const loadedCams = loadStoredCameras();
    if (loadedCams.length === 0) return [];
    return loadStoredAlerts(loadedCams.map((c) => c.id));
  });

  // Modals state
  const [isAddCameraOpen, setIsAddCameraOpen] = useState(false);
  const [isA11yOpen, setIsA11yOpen] = useState(false);
  const [investigatingIncident, setInvestigatingIncident] = useState<AlertIncident | null>(null);
  const [dossierPlate, setDossierPlate] = useState<{ plate: string; cropUrl?: string } | null>(null);

  // Command center query trigger from CommandBar / Live Monitor
  const [pendingCommandQuery, setPendingCommandQuery] = useState<string | null>(null);
  const [pendingCommandAttachment, setPendingCommandAttachment] = useState<any | null>(null);

  // ANPR Plate Registry records collected from active camera detections (never hydrated from stale storage)
  const [plateRecords, setPlateRecords] = useState<PlateRegistryRecord[]>([]);

  // Append-only platform audit event log
  const [eventLog, setEventLog] = useState<PlatformEventLogEntry[]>(() => loadStoredEventLog());

  // Real analysis & HUD metrics state
  const [activeAnalysisFps, setActiveAnalysisFps] = useState<number | null>(null);
  const [activeDetectionLatencyMs, setActiveDetectionLatencyMs] = useState<number | null>(null);
  const [cameraStreamState, setCameraStreamState] = useState<'HEALTHY' | 'DEGRADED' | 'OFFLINE'>('HEALTHY');
  const [alertLatencySamples, setAlertLatencySamples] = useState<number[]>([]);
  const [rawLatencyLogs, setRawLatencyLogs] = useState<Array<{
    id: string;
    rule: string;
    cameraName: string;
    detectedAt: number;
    alertedAt: number;
    latencyMs: number;
    humanTime: string;
  }>>([]);
  const [showLatencyModal, setShowLatencyModal] = useState<boolean>(false);
  const [activeDatabaseEngine, setActiveDatabaseEngine] = useState<string | null>(null);
  const [activeDatabaseStatus, setActiveDatabaseStatus] = useState<string | null>(null);
  const [infraStatus, setInfraStatus] = useState<'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'CONNECTING'>('CONNECTING');
  const [infraDetails, setInfraDetails] = useState<string>('Checking backend services...');
  const persistedPlateKeysRef = React.useRef<Set<string>>(new Set());

  // Auto-sync state changes with storage
  useEffect(() => {
    saveStoredCameras(cameras);
  }, [cameras]);

  useEffect(() => {
    saveStoredAlerts(alerts);
  }, [alerts]);

  useEffect(() => {
    saveStoredPlateRecords(plateRecords);
  }, [plateRecords]);

  // Check active database engine and infrastructure health from /api/health
  useEffect(() => {
    const checkDb = () => {
      fetch('/api/health')
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!data) {
            setInfraStatus('OFFLINE');
            setInfraDetails('Gateway /api/health unavailable');
            setActiveDatabaseStatus('OFFLINE');
            setActiveDatabaseEngine((prev) => prev || 'UNAVAILABLE');
            return;
          }
          const dbObj = data?.services?.database || data?.services?.coreService?.services?.database;
          const dbEngine = dbObj?.engine || null;
          const dbStatus = dbObj?.status ? String(dbObj.status).toUpperCase() : 'UNKNOWN';
          if (dbEngine) {
            setActiveDatabaseEngine(dbEngine);
          } else {
            setActiveDatabaseEngine('UNAVAILABLE');
          }
          setActiveDatabaseStatus(dbStatus);
          const resolvedInfra =
            data?.infraStatus === 'ONLINE' || data?.infraStatus === 'DEGRADED' || data?.infraStatus === 'OFFLINE'
              ? data.infraStatus
              : data?.status === 'ok' && dbStatus === 'UP'
                ? 'ONLINE'
                : 'DEGRADED';
          setInfraStatus(resolvedInfra);
          if (Array.isArray(data?.degradedReasons) && data.degradedReasons.length > 0) {
            setInfraDetails(`Degraded: ${data.degradedReasons.join(', ')}`);
          } else {
            setInfraDetails(`Infrastructure: ${resolvedInfra}`);
          }
        })
        .catch(() => {
          setInfraStatus('OFFLINE');
          setInfraDetails('Gateway unreachable');
          setActiveDatabaseStatus('OFFLINE');
          setActiveDatabaseEngine((prev) => prev || 'UNAVAILABLE');
        });
    };
    checkDb();
    const iv = setInterval(checkDb, 10000);
    return () => clearInterval(iv);
  }, []);

  // Compute median & p95 over real events
  const latencyMetrics = React.useMemo(() => {
    if (alertLatencySamples.length === 0) return { median: null, p95: null, count: 0 };
    const sorted = [...alertLatencySamples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length * 0.5)];
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    return { median, p95, count: sorted.length };
  }, [alertLatencySamples]);

  // Hydrate from PostgreSQL database via Core Service on mount
  useEffect(() => {
    let cancelled = false;

    const normalizeHydratedAlert = (raw: any): AlertIncident => {
      const meta = (raw?.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}) as Record<string, any>;
      const rawStatus = String(raw?.status || 'OPEN').toUpperCase();
      const mappedStatus: AlertIncident['status'] =
        rawStatus === 'ACKNOWLEDGED'
          ? 'acknowledged'
          : rawStatus === 'ESCALATED'
          ? 'escalated'
          : rawStatus === 'RESOLVED' || rawStatus === 'CLOSED'
          ? 'closed'
          : 'active';
      const rawSev = String(raw?.severity || 'medium').toLowerCase();
      const mappedSev = (['normal', 'low', 'medium', 'high', 'critical'].includes(rawSev) ? rawSev : 'medium') as AlertIncident['severity'];
      const tsParsed = typeof raw?.timestamp === 'number'
        ? raw.timestamp
        : (raw?.timestamp ? Date.parse(String(raw.timestamp)) : Date.now());
      return {
        id: String(raw?.id || `alert-${Date.now()}`),
        cameraId: String(raw?.cameraId || 'unknown'),
        cameraName: String(raw?.cameraName || 'Surveillance Node'),
        timestamp: Number.isFinite(tsParsed) ? tsParsed : Date.now(),
        videoTime: typeof meta.videoTime === 'number' ? meta.videoTime : 0,
        title: String(meta.title || raw?.type || 'Security Alert'),
        description: raw?.description || meta.title,
        severity: mappedSev,
        riskScore: typeof meta.riskScore === 'number' ? meta.riskScore : (mappedSev === 'critical' ? 85 : mappedSev === 'high' ? 70 : 50),
        riskFactors: Array.isArray(meta.riskFactors) ? meta.riskFactors : [],
        objectClass: meta.objectClass || 'person',
        objectId: typeof meta.objectId === 'number' ? meta.objectId : 0,
        confidence: typeof meta.confidence === 'number' ? meta.confidence : 80,
        anprPlate: meta.anprPlate,
        anprConfidence: meta.anprConfidence,
        ruleType: meta.ruleType,
        zoneId: meta.zoneId,
        zoneName: meta.zoneName,
        direction: meta.direction,
        speed: meta.speed,
        status: mappedStatus,
        auditTrail: Array.isArray(meta.auditTrail) ? meta.auditTrail : [],
      };
    };

    const normalizeHydratedZone = (z: any): VirtualZone => {
      const pts = Array.isArray(z?.points) && z.points.length > 0 ? z.points : (Array.isArray(z?.polygon) ? z.polygon : []);
      const rawType = String(z?.type || 'polygon').toLowerCase();
      return {
        id: String(z?.id || `zone-${Date.now()}`),
        cameraId: String(z?.cameraId || ''),
        name: String(z?.name || 'Restricted Zone'),
        type: rawType === 'line' || pts.length === 2 ? 'line' : 'polygon',
        points: pts,
        enabled: z?.enabled !== undefined ? Boolean(z.enabled) : (z?.active !== undefined ? Boolean(z.active) : true),
        color: z?.color || '#EF4444',
        direction: z?.direction || 'any',
        alertOnClasses: Array.isArray(z?.alertOnClasses) && z.alertOnClasses.length > 0 ? z.alertOnClasses : ['pedestrian', 'car', 'truck/bus', 'two-wheeler'],
        dwellThresholdSec: typeof z?.dwellThresholdSec === 'number' ? z.dwellThresholdSec : undefined,
        createdAt: typeof z?.createdAt === 'number' ? z.createdAt : Date.now(),
      };
    };

    Promise.all([
      fetch('/api/cameras').then((res) => (res.ok ? res.json() : null)).catch(() => null),
      fetch('/api/zones').then((res) => (res.ok ? res.json() : null)).catch(() => null),
    ])
      .then(async ([camData, zoneData]) => {
        if (cancelled) return;
        const zonesByCamera = new Map<string, VirtualZone[]>();
        if (Array.isArray(zoneData)) {
          for (const rawZ of zoneData) {
            const nz = normalizeHydratedZone(rawZ);
            if (!nz.cameraId) continue;
            const list = zonesByCamera.get(nz.cameraId) || [];
            list.push(nz);
            zonesByCamera.set(nz.cameraId, list);
          }
        }
        if (Array.isArray(camData)) {
          if (camData.length === 0) {
            setCameras((prev) => prev.filter((c) => c.hydratedFromPersistence === false));
            return;
          }
          const sanitized = camData
            .filter((dbCam: any) => Boolean(dbCam && dbCam.id))
            .map((dbCam: any) => {
              const existing = camerasRef.current.find((c) => c.id === dbCam.id);
              const hydrated = sanitizeHydratedCameraRecord(dbCam, { existing, hydratedFromPersistence: true });
              const persistedZones = zonesByCamera.get(hydrated.id);
              return persistedZones && persistedZones.length > 0 && (!hydrated.zones || hydrated.zones.length === 0)
                ? { ...hydrated, zones: persistedZones }
                : hydrated;
            });
          setCameras(sanitized);

          const probed = await Promise.all(sanitized.map((cam) => probeCameraSource(cam)));
          if (!cancelled) {
            const probeMap = new Map(probed.map((p) => [p.id, p]));
            setCameras((prev) =>
              prev.map((c) => {
                if (c.hydratedFromPersistence === false && c.healthClassification === 'READY') {
                  return c;
                }
                return probeMap.get(c.id) || c;
              })
            );
          }
        }
      })
      .catch((err) => {
        console.warn('[IBVAP] Failed to hydrate cameras/zones from Core Service:', err);
      });

    fetch('/api/alerts')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) {
          const normalized = data.map(normalizeHydratedAlert);
          setAlerts((prev) => (prev.length === 0 ? normalized : prev));
        }
      })
      .catch((err) => {
        console.warn('[IBVAP] Failed to hydrate alerts from Core Service:', err);
      });

    fetch('/api/vehicles')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) {
          setPlateRecords((prev) => {
            if (prev.length > 0) return prev;
            const hydrated: PlateRegistryRecord[] = [];
            const seenPlates = new Set<string>();
            const byTrackKey = new Map<string, number>();
            for (const v of data) {
              const rawPlate = String(v?.plateNumber || v?.normalizedPlate || '')
                .toUpperCase()
                .replace(/[^A-Z0-9]/g, '');
              if (
                !rawPlate ||
                rawPlate.length < 6 ||
                isPlaceholderOrGarbledOcr(rawPlate) ||
                (isIncompletePlateCandidate(rawPlate) && !/\d+$/.test(rawPlate)) ||
                seenPlates.has(rawPlate)
              ) {
                continue;
              }
              seenPlates.add(rawPlate);
              const confPct = typeof v.confidence === 'number'
                ? (v.confidence <= 1.0 ? Math.round(v.confidence * 1000) / 10 : Math.round(v.confidence * 10) / 10)
                : 0;
              const isIncomplete = isIncompletePlateCandidate(rawPlate);
              const isValid = confPct >= 80 && !isIncomplete && hasValidStatutoryPlateSyntax(rawPlate);
              const status: PlateStatus = isValid ? 'Valid format' : 'Low confidence - needs review';
              const dossier = lookupVehicleDossier(rawPlate);
              const trackKey =
                v.cameraId && typeof v.trackId === 'number'
                  ? `${v.cameraId}:${v.trackId}:${rawPlate.slice(0, 6)}`
                  : null;
              if (trackKey && byTrackKey.has(trackKey)) {
                const idx = byTrackKey.get(trackKey)!;
                const existing = hydrated[idx];
                const upgradeToValid = isValid && !existing.isValidFormat;
                const higherConf = confPct > existing.confidence && isValid === existing.isValidFormat;
                const altReads = new Set(existing.alternativeReads || []);
                if (upgradeToValid || higherConf) {
                  if (existing.plateNumber && existing.plateNumber !== rawPlate) {
                    altReads.add(existing.plateNumber);
                  }
                  altReads.delete(rawPlate);
                  hydrated[idx] = {
                    ...existing,
                    id: v.id || existing.id,
                    plateNumber: rawPlate,
                    rawOcrText: rawPlate,
                    bestGuessPlate: rawPlate,
                    status,
                    recognitionState: isValid ? 'CONFIRMED' : 'NEEDS_REVIEW',
                    formatValidationStatus: isValid ? 'Valid format' : 'Candidate needs review',
                    isValidFormat: isValid,
                    isIncompleteCandidate: isIncomplete,
                    formatType: isValid ? 'standard' : 'invalid',
                    confidence: Math.max(existing.confidence, confPct),
                    alternativeReads: Array.from(altReads),
                    videoTime: typeof v.timestampInSource === 'number' ? v.timestampInSource : existing.videoTime,
                    dossier: dossier || existing.dossier || null,
                  };
                } else if (rawPlate !== existing.plateNumber) {
                  altReads.add(rawPlate);
                  hydrated[idx] = {
                    ...existing,
                    alternativeReads: Array.from(altReads),
                  };
                }
                continue;
              }
              const nextRec: PlateRegistryRecord = {
                id: v.id || `rec-${rawPlate}-${v.trackId || Date.now()}`,
                plateNumber: rawPlate,
                rawOcrText: rawPlate,
                bestGuessPlate: rawPlate,
                status,
                recognitionState: isValid ? 'CONFIRMED' : 'NEEDS_REVIEW',
                formatValidationStatus: isValid ? 'Valid format' : 'Candidate needs review',
                isValidFormat: isValid,
                isIncompleteCandidate: isIncomplete,
                formatType: isValid ? 'standard' : 'invalid',
                confidence: confPct,
                charConfidences: [],
                scaleUsed: 'db',
                attempts: 1,
                cameraId: v.cameraId || 'unknown',
                cameraName: v.cameraName || 'Surveillance Node',
                timestamp: v.recordedAt ? new Date(v.recordedAt).getTime() : Date.now(),
                videoTime: typeof v.timestampInSource === 'number' ? v.timestampInSource : 0,
                trackId: v.trackId,
                cropUrl: typeof v.plateCropBase64 === 'string' && v.plateCropBase64 ? v.plateCropBase64 : undefined,
                vehicleThumbnailUrl: typeof v.vehicleCropBase64 === 'string' && v.vehicleCropBase64 ? v.vehicleCropBase64 : undefined,
                vehicleClass: v.vehicleType || 'car',
                vehicleColor: v.color,
                dossier: dossier || null,
                officialLookupStatus: dossier ? 'Simulated Demo Record' : 'unavailable (no authorised source)',
              };
              if (trackKey) {
                byTrackKey.set(trackKey, hydrated.length);
              }
              hydrated.push(nextRec);
            }
            return hydrated;
          });
        }
      })
      .catch((err) => {
        console.warn('[IBVAP] Failed to hydrate vehicle records from Core Service:', err);
      });
  }, []);

  const [relinkingCameraIds, setRelinkingCameraIds] = useState<Record<string, boolean>>({});
  const [retryingCameraIds, setRetryingCameraIds] = useState<Record<string, boolean>>({});
  const [relinkErrors, setRelinkErrors] = useState<Record<string, string>>({});

  // Jump to specific camera and footage timestamp
  const [seekTarget, setSeekTarget] = useState<{ cameraId: string; time: number } | null>(null);

  // Accessibility settings (WCAG AA / AAA Compliance)
  const [a11ySettings, setA11ySettings] = useState<AccessibilitySettings>({
    highContrast: false,
    reducedMotion: false,
    textSize: 'normal',
  });

  // Apply accessibility settings to document root
  useEffect(() => {
    const root = document.documentElement;
    if (a11ySettings.highContrast) {
      root.classList.add('high-contrast');
    } else {
      root.classList.remove('high-contrast');
    }

    if (a11ySettings.reducedMotion) {
      root.classList.add('reduced-motion');
    } else {
      root.classList.remove('reduced-motion');
    }

    root.setAttribute('data-text-size', a11ySettings.textSize);
  }, [a11ySettings]);

  // Jump to footage handler
  const handleJumpToFootage = (cameraId: string, videoTime: number, _plateNumber: string) => {
    setSeekTarget({ cameraId, time: videoTime });
    setActiveTab('monitoring');
  };

  // Handle adding a camera
  const handleAddCamera = (rawCam: CameraFeedItem) => {
    const safeName = disambiguateCameraName(
      rawCam.name || rawCam.fileName || 'Camera',
      camerasRef.current.map((c) => c.name)
    );
    const newCam: CameraFeedItem = {
      ...rawCam,
      name: safeName,
    };

    setCameras((prev) => (prev.some((c) => c.id === newCam.id) ? prev : [...prev, newCam]));
    // When new footage is uploaded, drop orphaned tracks that don't belong to any active camera
    setPlateRecords((prev) =>
      prev.filter((r) => r.cameraId === newCam.id || camerasRef.current.some((c) => c.id === r.cameraId))
    );
    // Switch to monitoring tab so user immediately sees their camera
    setActiveTab('monitoring');

    // Persist camera to Core Service PostgreSQL — NEVER persist ephemeral browser blob: URLs
    const persistedStreamUrl =
      newCam.sourceUrl && newCam.sourceUrl.startsWith('blob:') ? '' : (newCam.sourceUrl || '');
    fetch('/api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: newCam.id,
        name: newCam.name,
        location: newCam.fileName || newCam.sourceType || 'file',
        streamUrl: persistedStreamUrl,
        status: newCam.status === 'error' ? 'OFFLINE' : 'ONLINE',
        fps: newCam.fps || 30,
        resolution: '1920x1080',
        isTestFixture: Boolean(newCam.isTestFixture),
        archived: Boolean(newCam.archived),
        sourceOrigin: newCam.sourceOrigin || (newCam.sourceType === 'file' ? 'UPLOAD_MEDIA' : 'LIVE_STREAM'),
      }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          console.error(`[IBVAP] Failed to persist added camera ${newCam.id} (${res.status}):`, text);
        }
      })
      .catch((err) => {
        console.error(`[IBVAP] Error persisting added camera ${newCam.id}:`, err);
      });

    // Decoupled Background Analysis: ONLY for usable active file cameras (never invalid/unavailable sources)
    const streamSrc = newCam.sourceUrl || newCam.fileName;
    if (
      isCameraUsableForActiveMonitor(newCam) &&
      streamSrc &&
      !streamSrc.startsWith('blob:') &&
      (newCam.sourceType === 'file' || streamSrc.endsWith('.mp4') || streamSrc.includes('sample') || newCam.fileName)
    ) {
      videoAnalysisService
        .analyzeVideo(
          newCam.id,
          streamSrc,
          undefined,
          (dp: any) => {
            handlePlateDetected({
              ...dp,
              cameraId: newCam.id,
              cameraName: newCam.name,
            });
          },
          newCam.fileName,
          newCam.name,
          { clipHash: newCam.clipHash }
        )
        .then((res) => {
          if (res?.discoveredPlates) {
            for (const dp of res.discoveredPlates) {
              handlePlateDetected({
                ...dp,
                cameraId: newCam.id,
                cameraName: newCam.name,
                analysisId: res.analysisId,
              });
            }
          }
        })
        .catch((err) => {
          console.error(`[IBVAP] Background video analysis failed for ${newCam.id}:`, err);
        });
    }
  };

  // Handle updating camera
  const handleUpdateCamera = (updatedCam: CameraFeedItem) => {
    const oldCam = camerasRef.current.find((c) => c.id === updatedCam.id);
    if (oldCam && oldCam.sourceUrl !== updatedCam.sourceUrl) {
      // Drop orphaned tracks from previous footage when new video source is assigned
      setPlateRecords((prev) => prev.filter((r) => r.cameraId !== updatedCam.id));
    }
    setCameras((prev) => prev.map((c) => (c.id === updatedCam.id ? updatedCam : c)));

    const persistedStreamUrl =
      updatedCam.sourceUrl && updatedCam.sourceUrl.startsWith('blob:') ? '' : (updatedCam.sourceUrl || '');
    // Persist camera and zones to Core Service PostgreSQL
    fetch('/api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: updatedCam.id,
        name: updatedCam.name,
        location: updatedCam.fileName || updatedCam.sourceType,
        streamUrl: persistedStreamUrl,
        status: updatedCam.status,
        fps: updatedCam.fps,
      }),
    }).catch(() => {});

    const prevZoneIds = new Set((oldCam?.zones || []).map((z) => z.id));
    const nextZoneIds = new Set((updatedCam.zones || []).map((z) => z.id));
    for (const oldZoneId of prevZoneIds) {
      if (!nextZoneIds.has(oldZoneId)) {
        fetch(`/api/zones/${encodeURIComponent(oldZoneId)}`, { method: 'DELETE' }).catch(() => {});
      }
    }

    if (updatedCam.zones && updatedCam.zones.length > 0) {
      updatedCam.zones.forEach((z) => {
        fetch('/api/zones', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: z.id,
            cameraId: z.cameraId || updatedCam.id,
            name: z.name,
            type: z.type,
            polygon: z.points,
            points: z.points,
            color: z.color,
            active: z.enabled,
            enabled: z.enabled,
            direction: z.direction || 'any',
            alertOnClasses: z.alertOnClasses || [],
            dwellThresholdSec: z.dwellThresholdSec,
          }),
        }).catch(() => {});
      });
    }

    if (updatedCam.aiSourceId) {
      fetch(`/api/vision/sources/${encodeURIComponent(updatedCam.aiSourceId)}/zones`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zones: updatedCam.zones || [] }),
      }).catch(() => {});
    }
  };

  // Handle removing camera
  const handleRemoveCamera = (cameraId: string) => {
    const targetCam = camerasRef.current.find((c) => c.id === cameraId);
    setCameras((prev) => prev.filter((c) => c.id !== cameraId));
    setPlateRecords((prev) => prev.filter((r) => r.cameraId !== cameraId));
    setAlerts((prev) => prev.filter((a) => a.cameraId !== cameraId));
    setEventLog((prev) => prev.filter((e) => e.cameraId !== cameraId));
    persistedPlateKeysRef.current.forEach((k) => {
      if (k.startsWith(`${cameraId}:`)) persistedPlateKeysRef.current.delete(k);
    });
    entityStore.clearCamera(cameraId);
    videoAnalysisService.clear(cameraId);
    fetch(`/api/cameras/${cameraId}`, { method: 'DELETE' }).catch(() => {});
    if (targetCam?.aiSourceId) {
      fetch(`/api/vision/sources/${encodeURIComponent(targetCam.aiSourceId)}`, { method: 'DELETE' }).catch(() => {});
    }
  };

  // Re-upload/relink an expired file feed with a durable server media reference
  const handleRelinkCamera = async (cameraId: string, file: File) => {
    setRelinkingCameraIds((prev) => ({ ...prev, [cameraId]: true }));
    setRelinkErrors((prev) => {
      const next = { ...prev };
      delete next[cameraId];
      return next;
    });
    try {
      const formData = new FormData();
      formData.append('file', file, file.name);
      const uploadRes = await fetch('/api/vision/media/upload', {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(60000),
      });
      const uploadData = await uploadRes.json().catch(() => ({}));
      if (!uploadRes.ok || !uploadData?.mediaUrl) {
        throw new Error(uploadData?.detail || uploadData?.error || `Upload failed (HTTP ${uploadRes.status})`);
      }
      const existingCam = camerasRef.current.find((c) => c.id === cameraId);
      const nativeFps = typeof uploadData.fps === 'number' && uploadData.fps > 0 ? uploadData.fps : (existingCam?.fps || 30);
      const updatedName = existingCam?.name || cleanCameraName(file.name, 1);

      await fetch(`/api/cameras/${encodeURIComponent(cameraId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: cameraId,
          name: updatedName,
          location: file.name,
          streamUrl: uploadData.mediaUrl,
          status: 'ONLINE',
          fps: nativeFps,
          archived: false,
          sourceOrigin: 'UPLOAD_MEDIA',
        }),
      });

      const nextCam: CameraFeedItem = {
        ...(existingCam || {
          id: cameraId,
          name: updatedName,
          isNightMode: false,
          zones: [],
          createdAt: Date.now(),
        }),
        name: updatedName,
        sourceType: 'file',
        sourceUrl: uploadData.mediaUrl,
        clipHash: uploadData.clipHash,
        fileName: file.name,
        fileSize: file.size,
        resolution:
          uploadData.width && uploadData.height
            ? { width: uploadData.width, height: uploadData.height }
            : existingCam?.resolution,
        status: 'active',
        fps: nativeFps,
        archived: false,
        isTestFixture: false,
        sourceOrigin: 'UPLOAD_MEDIA',
        healthClassification: 'READY',
        healthReason: undefined,
        hydratedFromPersistence: false,
      };
      setCameras((prev) => prev.map((c) => (c.id === cameraId ? nextCam : c)));
    } catch (err: any) {
      setRelinkErrors((prev) => ({
        ...prev,
        [cameraId]: err?.message || 'Failed to relink video cleanly.',
      }));
    } finally {
      setRelinkingCameraIds((prev) => {
        const next = { ...prev };
        delete next[cameraId];
        return next;
      });
    }
  };

  // Re-probe connection for an unavailable stream or media feed
  const handleRetryCamera = async (cameraId: string) => {
    const target = camerasRef.current.find((c) => c.id === cameraId);
    if (!target) return;
    setRetryingCameraIds((prev) => ({ ...prev, [cameraId]: true }));
    try {
      const checked = await probeCameraSource({ ...target, healthClassification: undefined });
      setCameras((prev) => prev.map((c) => (c.id === cameraId ? checked : c)));
    } finally {
      setRetryingCameraIds((prev) => {
        const next = { ...prev };
        delete next[cameraId];
        return next;
      });
    }
  };

  // Archive / restore feed from active workspace without deleting historical runs or plate records
  const handleArchiveCamera = async (cameraId: string, archived: boolean) => {
    try {
      const res = await fetch(`/api/cameras/${encodeURIComponent(cameraId)}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived }),
      });
      if (res.ok) {
        const target = camerasRef.current.find((c) => c.id === cameraId);
        if (target) {
          if (archived) {
            setCameras((prev) =>
              prev.map((c) =>
                c.id === cameraId
                  ? {
                      ...c,
                      archived: true,
                      status: 'paused',
                      healthClassification: 'ARCHIVED_TEST_FIXTURE',
                      healthReason: 'Archived from active workspace while preserving database history.',
                    }
                  : c
              )
            );
          } else {
            const restored = await probeCameraSource({
              ...target,
              archived: false,
              healthClassification: undefined,
            });
            setCameras((prev) => prev.map((c) => (c.id === cameraId ? restored : c)));
          }
        }
      }
    } catch (err) {
      console.warn('[IBVAP] Archive toggle failed:', err);
    }
  };

  // Handle real-time alert generated from continuous detection pass
  const handleAlertGenerated = (newAlert: AlertIncident) => {
    setAlerts((prev) => {
      // Avoid duplicate alert bursts for same object/zone in short window (< 3 seconds)
      const existing = prev.find(
        (a) =>
          a.cameraId === newAlert.cameraId &&
          a.objectId === newAlert.objectId &&
          Math.abs(a.timestamp - newAlert.timestamp) < 3000
      );
      if (existing) return prev;
      return [newAlert, ...prev];
    });

    // Collect real event-to-alert latency measurement sample
    if (newAlert.eventToAlertLatencyMs !== undefined) {
      setAlertLatencySamples((prev) => [...prev, newAlert.eventToAlertLatencyMs!].slice(-100));
      setRawLatencyLogs((prev) => [
        {
          id: newAlert.id,
          rule: newAlert.ruleType || newAlert.title,
          cameraName: newAlert.cameraName,
          detectedAt: newAlert.detectionTimestamp || Date.now(),
          alertedAt: newAlert.alertCreatedTimestamp || Date.now(),
          latencyMs: newAlert.eventToAlertLatencyMs!,
          humanTime: new Date(newAlert.timestamp).toLocaleTimeString(),
        },
        ...prev,
      ].slice(0, 100));
    }

    // Record into append-only platform event log
    const updatedLog = appendStoredEvent({
      timestamp: newAlert.timestamp,
      cameraName: newAlert.cameraName,
      cameraId: newAlert.cameraId,
      eventType: newAlert.title,
      riskScore: newAlert.riskScore,
      objectId: newAlert.objectId,
      details: `Severity: ${newAlert.severity}${newAlert.anprPlate ? ` • Plate: ${newAlert.anprPlate}` : ''}`,
    });
    setEventLog(updatedLog);

    // Persist full alert record to Core Service PostgreSQL DB so status workflows & reloads keep full fidelity
    fetch('/api/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: newAlert.id,
        cameraId: newAlert.cameraId,
        cameraName: newAlert.cameraName,
        severity: String(newAlert.severity || 'medium').toUpperCase(),
        type: String(newAlert.ruleType || 'zone_entry').toUpperCase(),
        description: newAlert.riskFactors?.[0]?.description || newAlert.title,
        timestamp: new Date(newAlert.timestamp).toISOString(),
        status: 'OPEN',
        metadata: {
          title: newAlert.title,
          riskScore: newAlert.riskScore,
          riskFactors: newAlert.riskFactors,
          objectClass: newAlert.objectClass,
          objectId: newAlert.objectId,
          confidence: newAlert.confidence,
          videoTime: newAlert.videoTime,
          ruleType: newAlert.ruleType,
          zoneId: newAlert.zoneId,
          zoneName: newAlert.zoneName,
          anprPlate: newAlert.anprPlate,
          anprConfidence: newAlert.anprConfidence,
          direction: newAlert.direction,
          speed: newAlert.speed,
          auditTrail: newAlert.auditTrail,
        },
      }),
    }).catch(() => {});

    // Persist event to Core Service for event fusion and incident creation
    fetch('/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cameraId: newAlert.cameraId,
        cameraName: newAlert.cameraName,
        eventType: newAlert.ruleType.toUpperCase(),
        entity: {
          class: newAlert.objectClass,
          trackId: newAlert.objectId,
          anprPlate: newAlert.anprPlate,
          direction: newAlert.direction,
          speed: newAlert.speed,
          riskScore: newAlert.riskScore,
          zoneId: newAlert.zoneId,
          zoneName: newAlert.zoneName,
          videoTime: newAlert.videoTime,
        },
      }),
    }).catch(() => {});

    // If an ANPR plate was detected in this alert, record into vehicle registry
    if (newAlert.anprPlate) {
      const plate = newAlert.anprPlate.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const confidence = newAlert.confidence || 85;
      const statusInfo = determinePlateStatus(plate, confidence);
      const status = statusInfo.status;
      const dossier = status === 'Valid format' ? lookupVehicleDossier(plate) : null;
      const cam = cameras.find((c) => c.id === newAlert.cameraId);

      setPlateRecords((prev) => {
        const existingRecent = prev.find(
          (r) => r.plateNumber === plate && Math.abs(r.timestamp - newAlert.timestamp) < 8000
        );
        if (existingRecent) return prev;

        const newRecord: PlateRegistryRecord = {
          id: `rec-${plate}-${Date.now()}`,
          plateNumber: plate,
          status,
          formatValidationStatus: status,
          isValidFormat: status === 'Valid format',
          formatType: statusInfo.formatType || 'invalid',
          confidence,
          cameraId: newAlert.cameraId,
          cameraName: cam?.name || 'Surveillance Node',
          timestamp: newAlert.timestamp,
          videoTime: newAlert.videoTime !== undefined ? newAlert.videoTime : 0,
          dossier,
          cropUrl: newAlert.entityCropUrl || newAlert.snapshotUrl,
          vehicleThumbnailUrl: newAlert.entityCropUrl || newAlert.snapshotUrl,
          trackId: newAlert.objectId,
        };
        return [newRecord, ...prev];
      });
    }
  };

  // Continuous ANPR detection handler for vehicles seen in playback (Strict Gating & One Vehicle One Identity)
  const handlePlateDetected = React.useCallback((plateInfo: {
    plate: string;
    confidence: number;
    cropUrl?: string;
    vehicleThumbnailUrl?: string;
    charConfidences?: number[];
    scaleUsed?: string;
    attempts?: number;
    isAiAssisted?: boolean;
    bestGuessPlate?: string;
    objectClass?: string;
    cameraId: string;
    cameraName?: string;
    videoTime: number;
    trackId?: number;
    formatType?: 'standard' | 'bharat' | 'invalid' | 'distance_gated';
    validationStatus?: string;
    isDualRow?: boolean;
    stateCode?: string;
    stateName?: string;
    rtoCode?: string;
    rtoOffice?: string;
    ocrModel?: string;
    vehicleClass?: string;
    vehicleColor?: string;
    vehicleColorHex?: string;
    vehicleCategory?: string;
    bodyType?: string;
    visualCharacteristics?: string;
    detectionConfidence?: number;
  }) => {
    // 1. Strictly vehicle classes only
    const rawClass = (plateInfo.objectClass || '').toLowerCase().trim();
    if (rawClass === 'person' || rawClass === 'pedestrian') {
      return;
    }

    const rawPlate = plateInfo.plate || '';
    const cleanPlate = rawPlate.toUpperCase().replace(/[^A-Z0-9]/g, '');

    // 2. Structural plate candidate filtering & Two-Tier Classification
    // Reject placeholder noise, zero/single-digit junk, or prefix fragments without trailing digits
    const isIncomplete = isIncompletePlateCandidate(cleanPlate);
    if (
      cleanPlate.length < 6 ||
      plateInfo.confidence < 50 ||
      isPlaceholderOrGarbledOcr(cleanPlate) ||
      (isIncomplete && !/\d+$/.test(cleanPlate))
    ) {
      return;
    }

    // Reject spurious background noise strings on vehicles without visible plates
    if (
      plateInfo.validationStatus?.includes('not visible') ||
      plateInfo.validationStatus?.includes('not legible') ||
      plateInfo.validationStatus?.toLowerCase().includes('unreadable')
    ) {
      return;
    }

    // Two-Tier Categorization:
    // Tier 1 (Valid): strict MoRTH 3-4 digit / Bharat format regex match, non-incomplete, and confidence >= 80
    // Tier 2 (Needs Review): partial/clipped or lower-confidence candidate (>=50% confidence) linked to vehicle
    const matchesStatutory = hasValidStatutoryPlateSyntax(cleanPlate);
    const isValidFormat = matchesStatutory && !isIncomplete && plateInfo.confidence >= 80;

    const status: PlateStatus = isValidFormat ? 'Valid format' : 'Low confidence - needs review';
    const validationStatus = isValidFormat ? 'Valid format' : 'Candidate needs review';

    // For real footage: Never attach fake owner/make/model dossiers. Only simulated seeds get dossiers.
    const dossier = lookupVehicleDossier(cleanPlate);
    const cam = camerasRef.current.find((c) => c.id === plateInfo.cameraId);

    // Persist sighting to Core Service PostgreSQL DB linked with analysisId (once per camera/analysis/plate)
    const activeAnalysisId =
      (plateInfo as any).analysisId ||
      videoAnalysisService.getAnalysisMeta(plateInfo.cameraId)?.analysisId ||
      videoAnalysisService.getCachedAnalysis(plateInfo.cameraId)?.analysisId ||
      entityStore.getCameraState(plateInfo.cameraId)?.analysisId;

    const persistKey = `${plateInfo.cameraId}:${activeAnalysisId || ''}:${cleanPlate}`;
    if (!persistedPlateKeysRef.current.has(persistKey)) {
      persistedPlateKeysRef.current.add(persistKey);
      fetch('/api/vehicles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plateNumber: cleanPlate,
          confidence: plateInfo.confidence / 100.0,
          cameraId: plateInfo.cameraId,
          cameraName: plateInfo.cameraName || cam?.name || 'Surveillance Node',
          vehicleType: plateInfo.objectClass,
          color: plateInfo.vehicleColor,
          timestampInSource: plateInfo.videoTime,
          trackId: plateInfo.trackId,
          analysisId: activeAnalysisId,
          plateCropBase64: plateInfo.cropUrl || undefined,
          vehicleCropBase64: plateInfo.vehicleThumbnailUrl || undefined,
        }),
      })
        .then(async (res) => {
          if (!res.ok) {
            persistedPlateKeysRef.current.delete(persistKey);
            const errBody = await res.text().catch(() => '');
            console.warn(`[IBVAP] Failed to persist vehicle observation (${res.status}):`, errBody);
          }
        })
        .catch((err) => {
          persistedPlateKeysRef.current.delete(persistKey);
          console.warn('[IBVAP] Network error persisting vehicle observation:', err);
        });
    }

    setPlateRecords((prev) => {
      // 3. One Vehicle = One Identity matching:
      // Match by:
      // a) trackId FIRST (if both available and equal)
      // b) exact normalized plate
      // c) edit distance <= 2
      // d) Spatio-temporal vehicle clustering:
      //    Same camera, within 3.5 seconds of each other,
      //    AND (same state code prefix e.g. 'HR', OR same vehicle class/color)
      const existingIdx = prev.findIndex((r) => {
        if (!r.plateNumber || r.plateNumber.length < 6) return false;
        if (r.plateNumber === cleanPlate) return true;

        const sameCam = !plateInfo.cameraId || !r.cameraId || r.cameraId === plateInfo.cameraId;
        const timeDiff = Math.abs((r.videoTime ?? 0) - (plateInfo.videoTime ?? 0));

        // Same tracked vehicle within 4s with 6-char shared prefix or strict prefix extension
        if (
          plateInfo.trackId &&
          r.trackId === plateInfo.trackId &&
          sameCam &&
          timeDiff <= 4.0 &&
          (cleanPlate.startsWith(r.plateNumber.slice(0, 6)) ||
            r.plateNumber.startsWith(cleanPlate.slice(0, 6)) ||
            cleanPlate.startsWith(r.plateNumber) ||
            r.plateNumber.startsWith(cleanPlate))
        ) {
          return true;
        }

        // Character edit distance <= 2 (restricted to same camera within close temporal window or identical plate)
        if (sameCam && Math.abs(r.plateNumber.length - cleanPlate.length) <= 2) {
          let diff = 0;
          const minLen = Math.min(r.plateNumber.length, cleanPlate.length);
          for (let i = 0; i < minLen; i++) {
            if (r.plateNumber[i] !== cleanPlate[i]) diff++;
          }
          diff += Math.abs(r.plateNumber.length - cleanPlate.length);
          if (diff <= 2) return true;
        }

        // Prefix completion across close frames on the same camera (e.g. KA01MW4 -> KA01MW4498)
        if (
          sameCam &&
          timeDiff <= 3.5 &&
          ((r.plateNumber.length >= 6 && cleanPlate.startsWith(r.plateNumber)) ||
            (cleanPlate.length >= 6 && r.plateNumber.startsWith(cleanPlate)))
        ) {
          return true;
        }

        return false;
      });

      if (existingIdx >= 0) {
        // Vehicle already exists in registry - update sightings, confidence, and best crop
        const existing = prev[existingIdx];
        const updated = [...prev];
        const higherConfidence = plateInfo.confidence > existing.confidence;
        const upgradeToValid = isValidFormat && !existing.isValidFormat;

        // Preserve all candidate reads under alternativeReads: string[]
        const altReads = new Set(existing.alternativeReads || []);
        if (existing.plateNumber && existing.plateNumber !== cleanPlate) {
          altReads.add(existing.plateNumber);
        }
        if (cleanPlate && cleanPlate !== existing.plateNumber) {
          altReads.add(cleanPlate);
        }
        // Authoritative plate: valid format wins, or higher confidence
        const winningPlate = (upgradeToValid || (higherConfidence && isValidFormat === existing.isValidFormat)) ? cleanPlate : existing.plateNumber;
        altReads.delete(winningPlate);

        updated[existingIdx] = {
          ...existing,
          plateNumber: winningPlate,
          rawOcrText: cleanPlate,
          bestGuessPlate: winningPlate,
          alternativeReads: Array.from(altReads),
          status: (upgradeToValid || (existing.isValidFormat && isValidFormat)) ? 'Valid format' : (existing.status === 'Valid format' ? 'Valid format' : status),
          recognitionState: (upgradeToValid || existing.isValidFormat || isValidFormat) ? 'CONFIRMED' : 'NEEDS_REVIEW',
          isValidFormat: existing.isValidFormat || isValidFormat,
          isIncompleteCandidate: (upgradeToValid || existing.isValidFormat || isValidFormat) ? false : isIncomplete,
          formatValidationStatus: (upgradeToValid || (existing.isValidFormat && isValidFormat)) ? 'Valid format' : validationStatus,
          confidence: Math.max(existing.confidence, plateInfo.confidence),
          cropUrl: (upgradeToValid || higherConfidence) ? (plateInfo.cropUrl || existing.cropUrl) : (existing.cropUrl || plateInfo.cropUrl),
          vehicleThumbnailUrl: plateInfo.vehicleThumbnailUrl || existing.vehicleThumbnailUrl,
          videoTime: existing.videoTime || plateInfo.videoTime,
          attempts: (existing.attempts || 1) + 1,
        };
        saveStoredPlateRecords(updated);
        return updated;
      }

      // 4. Create new vehicle registry record
      const visualClassEstimate = plateInfo.objectClass ? `Estimate: ${plateInfo.objectClass}` : 'Vehicle (Visual Estimate)';
      const visualColorEstimate = plateInfo.vehicleColor ? `Estimate: ${plateInfo.vehicleColor}` : undefined;

      const newRecord: PlateRegistryRecord = {
        id: `rec-${cleanPlate}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        plateNumber: cleanPlate,
        rawOcrText: cleanPlate,
        status,
        recognitionState: isValidFormat ? 'CONFIRMED' : 'NEEDS_REVIEW',
        formatValidationStatus: validationStatus,
        isValidFormat,
        isIncompleteCandidate: isIncomplete,
        formatType: isValidFormat ? (plateInfo.formatType || 'standard') : 'invalid',
        confidence: plateInfo.confidence,
        cameraId: plateInfo.cameraId,
        cameraName: plateInfo.cameraName || cam?.name || 'Surveillance Node',
        timestamp: Date.now(),
        videoTime: plateInfo.videoTime,
        trackId: plateInfo.trackId,
        cropUrl: plateInfo.cropUrl,
        vehicleThumbnailUrl: plateInfo.vehicleThumbnailUrl || plateInfo.cropUrl,
        charConfidences: plateInfo.charConfidences,
        scaleUsed: plateInfo.scaleUsed,
        attempts: plateInfo.attempts || 1,
        bestGuessPlate: cleanPlate,
        isAiAssisted: Boolean(plateInfo.isAiAssisted),
        dossier: dossier || null,
        isDualRow: plateInfo.isDualRow,
        stateCode: plateInfo.stateCode,
        stateName: plateInfo.stateName,
        rtoCode: plateInfo.rtoCode,
        rtoOffice: plateInfo.rtoOffice,
        ocrModel: plateInfo.ocrModel,
        vehicleClass: visualClassEstimate,
        vehicleColor: visualColorEstimate,
        vehicleColorHex: plateInfo.vehicleColorHex,
        vehicleCategory: plateInfo.vehicleCategory,
        bodyType: plateInfo.bodyType,
        visualCharacteristics: plateInfo.visualCharacteristics,
        detectionConfidence: plateInfo.detectionConfidence,
        officialLookupStatus: dossier ? 'Simulated Demo Record' : 'unavailable (no authorised source)',
      };

      const updated = [newRecord, ...prev].slice(0, 80);
      saveStoredPlateRecords(updated);
      return updated;
    });
  }, []);

  // Alert actions with audit trail
  const handleAcknowledgeAlert = (alertId: string) => {
    const now = Date.now();
    const audit: AlertAuditEntry = {
      id: `audit-${now}`,
      action: 'acknowledged',
      actor: 'Security Operator',
      timestamp: now,
      note: 'Incident acknowledged by monitoring station operator.',
    };

    const targetAlert = alerts.find((a) => a.id === alertId);
    const updatedLog = appendStoredEvent({
      timestamp: now,
      cameraName: targetAlert?.cameraName || 'Surveillance Node',
      cameraId: targetAlert?.cameraId,
      eventType: 'Alert Acknowledged',
      riskScore: targetAlert?.riskScore || 0,
      objectId: targetAlert?.objectId,
      details: `Operator acknowledged incident: ${targetAlert?.title || alertId}`,
    });
    setEventLog(updatedLog);

    // Persist acknowledgment to Core Service & write audit log
    fetch(`/api/incidents/${alertId}/acknowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'operator' }),
    }).catch(() => {});
    fetch(`/api/alerts/${alertId}/acknowledge`, { method: 'PUT' })
      .then((res) => {
        if (!res.ok && res.status !== 404) {
          console.warn(`[IBVAP] Failed to acknowledge alert ${alertId}: ${res.status}`);
        }
      })
      .catch((err) => console.warn('[IBVAP] Alert acknowledge request failed:', err));
    fetch('/api/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: 'operator',
        action: 'ACKNOWLEDGE',
        targetType: 'ALERT',
        targetId: alertId,
        details: { status: 'acknowledged' },
      }),
    }).catch(() => {});

    setAlerts((prev) =>
      prev.map((a) =>
        a.id === alertId
          ? {
              ...a,
              status: 'acknowledged',
              auditTrail: [...a.auditTrail, audit],
            }
          : a
      )
    );
  };

  const handleEscalateAlert = (alertId: string) => {
    const now = Date.now();
    const audit: AlertAuditEntry = {
      id: `audit-${now}`,
      action: 'escalated',
      actor: 'Security Operator',
      timestamp: now,
      note: 'Escalated to Active Field Dispatch Team.',
    };

    const targetAlert = alerts.find((a) => a.id === alertId);
    const updatedLog = appendStoredEvent({
      timestamp: now,
      cameraName: targetAlert?.cameraName || 'Surveillance Node',
      cameraId: targetAlert?.cameraId,
      eventType: 'Alert Escalated',
      riskScore: targetAlert?.riskScore || 80,
      objectId: targetAlert?.objectId,
      details: `Incident escalated to field tactical team: ${targetAlert?.title || alertId}`,
    });
    setEventLog(updatedLog);

    // Persist escalation to Core Service & write audit log
    fetch(`/api/incidents/${alertId}/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'operator', notes: 'Tactical response dispatched.' }),
    }).catch(() => {});
    fetch(`/api/alerts/${alertId}/escalate`, { method: 'PUT' })
      .then((res) => {
        if (!res.ok && res.status !== 404) {
          console.warn(`[IBVAP] Failed to escalate alert ${alertId}: ${res.status}`);
        }
      })
      .catch((err) => console.warn('[IBVAP] Alert escalate request failed:', err));
    fetch('/api/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: 'operator',
        action: 'ESCALATE',
        targetType: 'ALERT',
        targetId: alertId,
        details: { status: 'escalated' },
      }),
    }).catch(() => {});

    setAlerts((prev) =>
      prev.map((a) =>
        a.id === alertId
          ? {
              ...a,
              status: 'escalated',
              auditTrail: [...a.auditTrail, audit],
            }
          : a
      )
    );
  };

  const handleCloseAlert = (alertId: string) => {
    const now = Date.now();
    const audit: AlertAuditEntry = {
      id: `audit-${now}`,
      action: 'closed',
      actor: 'Security Operator',
      timestamp: now,
      note: 'Threat neutralized / marked false positive. Case closed.',
    };

    const targetAlert = alerts.find((a) => a.id === alertId);
    const updatedLog = appendStoredEvent({
      timestamp: now,
      cameraName: targetAlert?.cameraName || 'Surveillance Node',
      cameraId: targetAlert?.cameraId,
      eventType: 'Alert Closed',
      riskScore: targetAlert?.riskScore || 0,
      objectId: targetAlert?.objectId,
      details: `Incident closed: ${targetAlert?.title || alertId}`,
    });
    setEventLog(updatedLog);

    // Persist closure to Core Service & write audit log
    fetch(`/api/incidents/${alertId}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'operator', notes: 'Threat neutralized / case closed.' }),
    }).catch(() => {});
    fetch(`/api/alerts/${alertId}/resolve`, { method: 'PUT' })
      .then((res) => {
        if (!res.ok && res.status !== 404) {
          console.warn(`[IBVAP] Failed to resolve alert ${alertId}: ${res.status}`);
        }
      })
      .catch((err) => console.warn('[IBVAP] Alert resolve request failed:', err));
    fetch('/api/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: 'operator',
        action: 'CLOSE',
        targetType: 'ALERT',
        targetId: alertId,
        details: { status: 'closed' },
      }),
    }).catch(() => {});

    setAlerts((prev) =>
      prev.map((a) =>
        a.id === alertId
          ? {
              ...a,
              status: 'closed',
              auditTrail: [...a.auditTrail, audit],
            }
          : a
      )
    );
  };

  // Load explicit demo camera preset
  const handleLoadDemoData = () => {
    const now = Date.now();
    const demoCams: CameraFeedItem[] = [
      {
        id: 'cam-demo-gate',
        name: 'Sector 4 Vehicle Checkpoint',
        sourceType: 'file',
        status: 'active',
        fps: 30,
        resolution: { width: 1280, height: 720 },
        sourceUrl: '/samples/whatsapp_video_2026_09_09_842pm.mp4',
        isNightMode: true,
        healthClassification: 'READY',
        sourceOrigin: 'DEMO_PRESET',
        hydratedFromPersistence: false,
        createdAt: now,
        zones: [
          {
            id: 'zone-demo-perimeter',
            cameraId: 'cam-demo-gate',
            name: 'Restricted Perimeter Shoulder',
            points: [
              { x: 0.02, y: 0.10 },
              { x: 0.22, y: 0.10 },
              { x: 0.22, y: 0.40 },
              { x: 0.02, y: 0.40 },
            ],
            type: 'polygon',
            color: '#ef4444',
            enabled: true,
            alertOnClasses: ['pedestrian', 'person', 'car', 'two-wheeler'],
            dwellThresholdSec: 5.0,
            createdAt: now,
          },
        ],
      },
    ];

    const demoPlates: PlateRegistryRecord[] = [
      {
        id: 'rec-demo-tn55cz5446',
        plateNumber: 'TN55CZ5446',
        bestGuessPlate: 'TN55CZ5446',
        status: 'Valid format',
        formatValidationStatus: 'Valid format',
        isValidFormat: true,
        formatType: 'standard',
        confidence: 100.0,
        charConfidences: [100, 100, 100, 100, 100, 100, 100, 100, 100, 100],
        scaleUsed: 'native',
        attempts: 1,
        cameraId: 'cam-demo-gate',
        cameraName: 'Sector 4 Vehicle Checkpoint',
        timestamp: now - 1800000,
        videoTime: 0.63,
        trackId: 101,
        isDemo: true,
        stateCode: 'TN',
        stateName: 'Tamil Nadu',
        rtoCode: '55',
        rtoOffice: 'Pudukkottai RTO (Tamil Nadu)',
        vehicleClass: 'car',
        dossier: null,
      },
      {
        id: 'rec-demo-ka01mw4498',
        plateNumber: 'KA01MW4498',
        bestGuessPlate: 'KA01MW4498',
        status: 'Valid format',
        formatValidationStatus: 'Valid format',
        isValidFormat: true,
        formatType: 'standard',
        confidence: 99.8,
        charConfidences: [100, 100, 100, 100, 100, 99, 100, 100, 100, 99],
        scaleUsed: 'native',
        attempts: 2,
        cameraId: 'cam-demo-gate',
        cameraName: 'Sector 4 Vehicle Checkpoint',
        timestamp: now - 1200000,
        videoTime: 4.17,
        trackId: 44,
        isDemo: true,
        stateCode: 'KA',
        stateName: 'Karnataka',
        rtoCode: '01',
        rtoOffice: 'Koramangala RTO (Bengaluru Central)',
        vehicleClass: 'car',
        dossier: null,
      },
      {
        id: 'rec-demo-ka51abk51',
        plateNumber: 'KA51ABK51',
        bestGuessPlate: 'KA51ABK51',
        status: 'Low confidence - needs review',
        formatValidationStatus: 'Low confidence - needs review',
        isValidFormat: false,
        formatType: 'standard',
        confidence: 67.2,
        charConfidences: [85, 82, 70, 68, 65, 62, 60, 58, 55],
        scaleUsed: 'upscaled_2x',
        attempts: 3,
        cameraId: 'cam-demo-gate',
        cameraName: 'Sector 4 Vehicle Checkpoint',
        timestamp: now - 600000,
        videoTime: 13.47,
        trackId: 130,
        isDemo: true,
        stateCode: 'KA',
        stateName: 'Karnataka',
        rtoCode: '51',
        rtoOffice: 'Electronic City RTO (Bengaluru South)',
        vehicleClass: 'car',
      },
      {
        id: 'rec-demo-ka03s453',
        plateNumber: 'KA03S453',
        bestGuessPlate: 'KA03S453',
        status: 'Valid format',
        formatValidationStatus: 'Valid format',
        isValidFormat: true,
        formatType: 'standard',
        confidence: 94.8,
        charConfidences: [98, 96, 95, 94, 95, 93, 92, 95],
        scaleUsed: 'native',
        attempts: 2,
        cameraId: 'cam-demo-gate',
        cameraName: 'Sector 4 Vehicle Checkpoint',
        timestamp: now - 400000,
        videoTime: 13.3,
        trackId: 147,
        isDemo: true,
        stateCode: 'KA',
        stateName: 'Karnataka',
        rtoCode: '03',
        rtoOffice: 'Indiranagar RTO (Bengaluru East)',
        vehicleClass: 'motorcycle',
      },
      {
        id: 'rec-demo-ka03gka53',
        plateNumber: 'KA03GKA53',
        bestGuessPlate: 'KA03GKA53',
        status: 'Low confidence - needs review',
        formatValidationStatus: 'Low confidence - needs review',
        isValidFormat: false,
        formatType: 'standard',
        confidence: 72.7,
        charConfidences: [88, 85, 78, 72, 70, 68, 65, 62, 60],
        scaleUsed: 'upscaled_2x',
        attempts: 2,
        cameraId: 'cam-demo-gate',
        cameraName: 'Sector 4 Vehicle Checkpoint',
        timestamp: now - 200000,
        videoTime: 14.17,
        trackId: 131,
        isDemo: true,
        stateCode: 'KA',
        stateName: 'Karnataka',
        rtoCode: '03',
        rtoOffice: 'Indiranagar RTO (Bengaluru East)',
        vehicleClass: 'truck',
      },
    ];

    setCameras(demoCams);
    setAlerts([]);
    setPlateRecords(demoPlates);

    // Pre-warm video analysis cache for the demo camera
    videoAnalysisService
      .analyzeVideo('cam-demo-gate', '/samples/whatsapp_video_2026_09_09_842pm.mp4', undefined, (dp: any) => {
        handlePlateDetected({
          ...dp,
          cameraId: 'cam-demo-gate',
          cameraName: 'Sector 4 Vehicle Checkpoint',
        });
      })
      .catch(() => {});
  };

  // Clear all platform data (1-click wipe with clear user confirmation)
  const handleClearAllData = async () => {
    const confirmed = typeof window !== 'undefined'
      ? window.confirm('Are you sure you want to reset all platform data? This will clear all cameras, alerts, incidents, zones, and vehicle records.')
      : true;
    if (!confirmed) return;

    for (const c of camerasRef.current) {
      if (c.aiSourceId) {
        fetch(`/api/vision/sources/${encodeURIComponent(c.aiSourceId)}`, { method: 'DELETE' }).catch(() => {});
      }
      videoAnalysisService.clear(c.id);
    }
    await clearStoredPlatformData();
    entityStore.clearAll();
    persistedPlateKeysRef.current.clear();
    if (typeof window !== 'undefined') {
      localStorage.removeItem('ibvap_plates_v8.0.0');
    }
    setCameras([]);
    setAlerts([]);
    setPlateRecords([]);
    setEventLog([]);
    setAlertLatencySamples([]);
    setRawLatencyLogs([]);
    setSeekTarget(null);
    setDossierPlate(null);
    setInvestigatingIncident(null);
  };

  // Clear demo & displayed ANPR registry state without wiping operational DB cameras
  const handleClearDemoPlateRecords = () => {
    setCameras((prev) => prev.filter((c) => !c.id.startsWith('cam-demo-')));
    setPlateRecords([]);
    saveStoredPlateRecords([]);
    if (typeof window !== 'undefined') {
      localStorage.removeItem('ibvap_plates_v8.0.0');
    }
  };

  // Operator manual plate correction (persisted to Core Service PostgreSQL DB)
  const handleCorrectPlate = (recordId: string, newPlate: string) => {
    const cleaned = newPlate.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!cleaned) return;
    const targetRec = plateRecords.find((rec) => rec.id === recordId);
    const statusInfo = determinePlateStatus(cleaned, 95);
    const status = statusInfo.status;
    const dossier = status === 'Valid format' ? lookupVehicleDossier(cleaned) : null;

    setPlateRecords((prev) =>
      prev.map((rec) => {
        if (rec.id !== recordId) return rec;
        return {
          ...rec,
          plateNumber: cleaned,
          status,
          formatValidationStatus: status,
          isValidFormat: status === 'Valid format',
          formatType: statusInfo.formatType || 'invalid',
          confidence: Math.max(rec.confidence, 95),
          dossier,
          manualCorrection: `Corrected from ${rec.plateNumber} to ${cleaned} by Security Operator`,
        };
      })
    );

    if (targetRec && !targetRec.isDemo) {
      fetch(`/api/vehicles/${encodeURIComponent(targetRec.plateNumber)}/correct`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ correctedPlate: cleaned, operator: 'Security Operator' }),
      })
        .then(async (res) => {
          if (res.status === 404) {
            await fetch('/api/vehicles', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                plateNumber: cleaned,
                confidence: 0.95,
                cameraId: targetRec.cameraId,
                cameraName: targetRec.cameraName,
                vehicleType: targetRec.vehicleClass,
                color: targetRec.vehicleColor,
                timestampInSource: targetRec.videoTime,
                trackId: targetRec.trackId,
                plateCropBase64: targetRec.cropUrl || undefined,
                vehicleCropBase64: targetRec.vehicleThumbnailUrl || undefined,
              }),
            });
          }
        })
        .catch((err) => console.warn('[IBVAP] Failed to persist manual plate correction:', err));
    }

    const updatedLog = appendStoredEvent({
      timestamp: Date.now(),
      cameraName: 'Vehicle Registry Station',
      eventType: 'Manual Plate Correction',
      riskScore: 10,
      details: `Operator corrected plate record ${recordId} (${targetRec?.plateNumber || 'unknown'}) to ${cleaned} (Status: ${status})`,
    });
    setEventLog(updatedLog);
  };

  // Upgrade record with AI-assisted plate read (persisted to Core Service PostgreSQL DB)
  const handleUpgradeRecordWithAi = (recordId: string, aiData: any) => {
    const rawText = (aiData.plateText || '').trim().toUpperCase();
    const cleanPlate = rawText.replace(/[^A-Z0-9]/g, '');
    const isConfirmed = Boolean(aiData.isConfirmed);
    const isValid = Boolean(aiData.isValidFormat);
    const status: PlateStatus = isConfirmed ? 'Valid format' : 'Low confidence - needs review';
    const dossier = isConfirmed && isValid ? lookupVehicleDossier(cleanPlate) : null;
    const targetRec = plateRecords.find((rec) => rec.id === recordId);

    setPlateRecords((prev) =>
      prev.map((rec) => {
        if (rec.id !== recordId) return rec;
        return {
          ...rec,
          plateNumber: cleanPlate && cleanPlate !== 'UNREADABLE' ? cleanPlate : rec.plateNumber,
          bestGuessPlate: cleanPlate && cleanPlate !== 'UNREADABLE' ? cleanPlate : rec.bestGuessPlate,
          status,
          formatValidationStatus: isConfirmed ? 'Valid (AI-assisted)' : 'Needs review',
          isValidFormat: isConfirmed && isValid,
          formatType: aiData.formatType || rec.formatType,
          confidence: Math.max(rec.confidence, aiData.confidence || 0),
          isAiAssisted: true,
          attempts: (rec.attempts || 1) + 1,
          dossier,
        };
      })
    );

    if (targetRec && !targetRec.isDemo && cleanPlate && cleanPlate !== 'UNREADABLE') {
      fetch(`/api/vehicles/${encodeURIComponent(targetRec.plateNumber)}/correct`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ correctedPlate: cleanPlate, operator: 'AI-Assisted Review' }),
      }).catch((err) => console.warn('[IBVAP] Failed to persist AI-upgraded plate:', err));
    }
  };

  const { readyFeeds, unavailableFeeds, archivedOrFixtureFeeds } = partitionCamerasByHealth(cameras);
  const feedCounters = computeFeedCounters(cameras);
  const workspaceCamerasForCopilot = [
    ...readyFeeds,
    ...unavailableFeeds.filter((c) => !c.isTestFixture),
  ];
  const excludedCameraIds = new Set(archivedOrFixtureFeeds.map((c) => c.id));
  const activeWorkspacePlateRecords = plateRecords.filter(
    (r) =>
      !excludedCameraIds.has(r.cameraId) &&
      !/integration[_\s-]*test/i.test(r.cameraName || '') &&
      !isPlaceholderOrGarbledOcr(r.plateNumber || '')
  );

  // Count unacknowledged active alerts strictly for currently loaded non-fixture cameras
  const activeAlertCount = cameras.length === 0
    ? 0
    : alerts.filter((a) => a.status === 'active' && cameras.some((c) => c.id === a.cameraId && !c.isTestFixture)).length;

  return (
    <div
      id="ibvap-root"
      className="min-h-screen bg-neutral-950 text-neutral-100 antialiased"
    >
      {/* Header / Navbar */}
      <Navbar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        cameraCount={feedCounters.activeCount}
        alertCount={activeAlertCount}
        plateCount={activeWorkspacePlateRecords.length}
        infraStatus={infraStatus}
        infraDetails={infraDetails}
        onOpenAddCamera={() => setIsAddCameraOpen(true)}
        onOpenAccessibility={() => setIsA11yOpen(true)}
        onLoadDemoScenario={handleLoadDemoData}
        onResetPlatform={handleClearAllData}
      />

      {/* Visible Database Fallback / Outage Warning Banner (PRD Step 3) */}
      {((activeDatabaseEngine && !activeDatabaseEngine.toLowerCase().includes('postgres')) ||
        (activeDatabaseStatus && activeDatabaseStatus !== 'UP')) && (
        <div id="h2-fallback-warning-banner" className="bg-amber-950/90 border-b border-amber-600/70 px-4 py-2 text-xs text-amber-200 flex items-center justify-between shadow-md">
          <div className="flex items-center gap-2">
            <span className="font-bold text-amber-400">⚠️ DATABASE WARNING:</span>
            <span>
              {activeDatabaseEngine && activeDatabaseEngine.toUpperCase().includes('H2')
                ? <>Running on local H2 fallback database (<code>{activeDatabaseEngine}</code>). Data is stored locally, but production PostgreSQL container is offline. To start production PostgreSQL: <code>docker compose up -d postgres</code>.</>
                : <>Database unavailable or degraded (<code>{activeDatabaseEngine || 'UNAVAILABLE'}</code>, status: <code>{activeDatabaseStatus || 'OFFLINE'}</code>). Ensure Core Service and PostgreSQL are running (<code>docker compose up -d postgres</code>).</>}
            </span>
          </div>
          <span className="font-mono text-[10px] bg-amber-900/80 border border-amber-700 px-2 py-0.5 rounded text-amber-300">
            {activeDatabaseEngine && activeDatabaseEngine.toUpperCase().includes('H2') ? 'H2_FALLBACK_ACTIVE' : 'DATABASE_UNAVAILABLE'}
          </span>
        </div>
      )}

      {/* Main Content Area */}
      <main className="mx-auto max-w-[1920px] px-3 py-6 sm:px-6">
        <div className={`pb-28 ${activeTab === 'monitoring' ? 'block' : 'hidden'}`}>
          {/* PRD Section 20 Metrics Panel */}
          <div
            id="prd-metrics-panel"
            data-testid="metrics-panel"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-neutral-800 bg-neutral-900/90 px-4 py-2.5 text-xs shadow-md backdrop-blur-sm"
          >
            <div className="flex items-center gap-4 flex-wrap">
              <div className="flex items-center gap-2">
                <span className={`flex h-2 w-2 rounded-full ${feedCounters.activeCount === 0 ? (feedCounters.unavailableCount > 0 ? 'bg-amber-500' : 'bg-neutral-600') : cameraStreamState === 'HEALTHY' ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
                <span className="font-semibold text-neutral-300">Camera Health:</span>
                <span id="metric-camera-health" className={`font-mono font-medium ${feedCounters.activeCount === 0 ? (feedCounters.unavailableCount > 0 ? 'text-amber-400' : 'text-neutral-500') : cameraStreamState === 'HEALTHY' ? 'text-emerald-400' : 'text-amber-400'}`}>
                  {feedCounters.activeCount > 0
                    ? (cameraStreamState === 'HEALTHY' ? 'ONLINE (HEALTHY)' : cameraStreamState === 'DEGRADED' ? 'DEGRADED' : 'OFFLINE')
                    : (feedCounters.unavailableCount > 0 ? 'UNAVAILABLE (0 ACTIVE)' : 'n/a')}
                </span>
              </div>
              <div className="h-3 w-px bg-neutral-700 hidden sm:block" />
              <div className="flex items-center gap-1.5">
                <span className="text-neutral-400">Analysis FPS:</span>
                <span id="metric-fps" className="font-mono font-semibold text-amber-300">
                  {feedCounters.activeCount > 0 && activeAnalysisFps !== null && activeAnalysisFps > 0 ? `${activeAnalysisFps} FPS` : 'n/a'}
                </span>
              </div>
              <div className="h-3 w-px bg-neutral-700 hidden sm:block" />
              <div className="flex items-center gap-1.5">
                <span className="text-neutral-400">Event-to-Alert Latency:</span>
                <span id="metric-latency" className="font-mono font-semibold text-cyan-400">
                  {latencyMetrics.median !== null
                    ? `${latencyMetrics.median}ms (median) / ${latencyMetrics.p95}ms (p95)`
                    : 'n/a'}
                </span>
                {latencyMetrics.count > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowLatencyModal(true)}
                    className="ml-1 text-[10px] text-cyan-400 underline hover:text-cyan-300"
                    title="View raw latency measurement audit log"
                  >
                    (raw log: {latencyMetrics.count} events)
                  </button>
                )}
              </div>
              <div className="h-3 w-px bg-neutral-700 hidden sm:block" />
              <div className="flex items-center gap-1.5">
                <span className="text-neutral-400">Database:</span>
                <span
                  id="metric-database"
                  className={`font-mono font-semibold px-1.5 py-0.5 rounded text-[10px] border ${
                    activeDatabaseStatus === 'UP' && activeDatabaseEngine && activeDatabaseEngine.toLowerCase().includes('postgres')
                      ? 'bg-emerald-950/70 border-emerald-800/80 text-emerald-400'
                      : 'bg-amber-950/70 border-amber-800/80 text-amber-300'
                  }`}
                >
                  {activeDatabaseEngine && activeDatabaseStatus
                    ? (activeDatabaseStatus === 'UP' ? activeDatabaseEngine : `${activeDatabaseEngine} (${activeDatabaseStatus})`)
                    : 'Checking database...'}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2 text-neutral-400 text-[11px] flex-wrap">
              <span>Active Feeds: <strong id="metric-active-feeds" className="text-neutral-200">{feedCounters.activeCount}</strong></span>
              {feedCounters.unavailableCount > 0 && (
                <>
                  <span>•</span>
                  <span>Unavailable Feeds: <strong id="metric-unavailable-feeds" className="text-amber-300">{feedCounters.unavailableCount}</strong></span>
                </>
              )}
              {feedCounters.archivedFixtureCount > 0 && (
                <>
                  <span>•</span>
                  <span>Archived / Fixtures: <strong id="metric-archived-fixtures" className="text-neutral-400">{feedCounters.archivedFixtureCount}</strong></span>
                </>
              )}
              <span>•</span>
              <span>Active Zones: <strong className="text-neutral-200">{feedCounters.activeZonesCount}</strong></span>
            </div>
          </div>

          <CameraGrid
            cameras={cameras}
            alerts={alerts}
            onUpdateCamera={handleUpdateCamera}
            onRemoveCamera={handleRemoveCamera}
            onRelinkCamera={handleRelinkCamera}
            onRetryCamera={handleRetryCamera}
            onArchiveCamera={handleArchiveCamera}
            relinkingCameraIds={relinkingCameraIds}
            retryingCameraIds={retryingCameraIds}
            relinkErrors={relinkErrors}
            onAlertGenerated={handleAlertGenerated}
            onSelectPlate={(plate, cropUrl) => setDossierPlate({ plate, cropUrl })}
            onPlateDetected={handlePlateDetected}
            onOpenAddCamera={() => setIsAddCameraOpen(true)}
            onAskAI={(prompt, attachment) => {
              setPendingCommandQuery(prompt);
              setPendingCommandAttachment(attachment || null);
              setActiveTab('command');
            }}
            reducedMotion={a11ySettings.reducedMotion}
            seekTarget={seekTarget}
            onMetricsUpdate={(m) => {
              setActiveAnalysisFps(m.analysisFps);
              setActiveDetectionLatencyMs(m.detectionLatencyMs);
              setCameraStreamState(m.streamState);
            }}
          />
        </div>

        {activeTab === 'anpr' && (
          <div className="h-[calc(100vh-140px)] pb-28">
            <ANPRRegistryView
              records={activeWorkspacePlateRecords}
              cameras={workspaceCamerasForCopilot}
              onJumpToFootage={handleJumpToFootage}
              onAskAI={(prompt) => {
                setPendingCommandQuery(prompt);
                setPendingCommandAttachment(null);
                setActiveTab('command');
              }}
              onLoadDemoData={handleLoadDemoData}
              onClearAllData={handleClearDemoPlateRecords}
              onCorrectPlate={handleCorrectPlate}
              onUpgradeRecordWithAi={handleUpgradeRecordWithAi}
              onOpenAddCamera={() => setIsAddCameraOpen(true)}
              onAddPlateRecord={(rec) => {
                setPlateRecords((prev) => {
                  const updated = [rec, ...prev];
                  saveStoredPlateRecords(updated);
                  return updated;
                });
                if (!rec.isDemo && rec.plateNumber && rec.plateNumber !== 'UNREADABLE') {
                  fetch('/api/vehicles', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      plateNumber: rec.plateNumber,
                      confidence: (rec.confidence || 0) / 100.0,
                      cameraId: rec.cameraId,
                      cameraName: rec.cameraName || 'Static Image Upload',
                      vehicleType: rec.vehicleClass || 'car',
                      color: rec.vehicleColor,
                      timestampInSource: rec.videoTime ?? 0,
                      trackId: rec.trackId ?? null,
                      plateCropBase64: rec.cropUrl || undefined,
                      vehicleCropBase64: rec.vehicleThumbnailUrl || undefined,
                    }),
                  }).catch(() => {});
                }
              }}
            />
          </div>
        )}

        {activeTab === 'alerts' && (
          <div className="h-[calc(100vh-140px)] pb-28">
            <AlertsPanel
              alerts={alerts}
              onAcknowledgeAlert={handleAcknowledgeAlert}
              onEscalateAlert={handleEscalateAlert}
              onCloseAlert={handleCloseAlert}
              onInvestigateAlert={(alert) => setInvestigatingIncident(alert)}
              onReplayAlert={(alert) => handleJumpToFootage(alert.cameraId, Math.max(0, (alert.videoTime || 0) - 3), alert.title)}
              onSelectPlate={(plate, cropUrl) => setDossierPlate({ plate, cropUrl })}
            />
          </div>
        )}

        {activeTab === 'command' && (
          <div className="h-[calc(100vh-140px)] pb-28">
            <AICommandCenter
              cameras={workspaceCamerasForCopilot}
              readyCameraCount={readyFeeds.length}
              alerts={alerts}
              plateRecords={activeWorkspacePlateRecords}
              onAcknowledgeAlert={handleAcknowledgeAlert}
              onEscalateAlert={handleEscalateAlert}
              onCloseAlert={handleCloseAlert}
              onSelectPlate={(plate) => setDossierPlate({ plate })}
              onOpenIncidentModal={(incident) => setInvestigatingIncident(incident)}
              initialQuery={pendingCommandQuery}
              onClearInitialQuery={() => setPendingCommandQuery(null)}
              initialAttachment={pendingCommandAttachment}
              onClearInitialAttachment={() => setPendingCommandAttachment(null)}
            />
          </div>
        )}

        {activeTab === 'intelligence' && (
          <div className="h-[calc(100vh-140px)] pb-28">
            <FootageIntelligenceView
              cameras={cameras}
              onOpenAddCamera={() => setIsAddCameraOpen(true)}
            />
          </div>
        )}

        {activeTab === 'search' && (
          <div className="h-[calc(100vh-140px)] pb-28">
            <SearchLogView
              incidents={alerts}
              cameras={cameras}
              eventLog={eventLog}
              onInvestigate={(incident) => setInvestigatingIncident(incident)}
              onSelectPlate={(plate) => setDossierPlate({ plate })}
              onReplayIncident={(camId, time, title) => handleJumpToFootage(camId, time, title)}
            />
          </div>
        )}

        {activeTab === 'topology' && showTopology && (
          <div className="h-[calc(100vh-140px)] pb-28">
            <TopologyView
              cameras={cameras}
              onSelectCamera={(_camId) => {
                setActiveTab('monitoring');
              }}
            />
          </div>
        )}
      </main>

      {/* Add Camera Modal */}
      <AddCameraModal
        isOpen={isAddCameraOpen}
        onClose={() => setIsAddCameraOpen(false)}
        onAddCamera={handleAddCamera}
        existingCameraNames={cameras.map((c) => c.name)}
      />

      {/* Accessibility Configuration Modal */}
      <AccessibilityModal
        isOpen={isA11yOpen}
        onClose={() => setIsA11yOpen(false)}
        settings={a11ySettings}
        onUpdateSettings={setA11ySettings}
      />

      {/* Vehicle Dossier Modal (SIMULATED DATA / PROTOTYPE) */}
      <PlateDossierModal
        isOpen={!!dossierPlate}
        onClose={() => setDossierPlate(null)}
        plateNumber={dossierPlate?.plate || null}
        anprCropUrl={dossierPlate?.cropUrl}
        onCorrectPlate={(oldPlate, newPlate) => {
          const clean = newPlate.toUpperCase().replace(/[^A-Z0-9]/g, '');
          const match = plateRecords.find((r) => r.plateNumber === oldPlate);
          if (match) {
            handleCorrectPlate(match.id, clean);
          } else {
            fetch(`/api/vehicles/${encodeURIComponent(oldPlate)}/correct`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ correctedPlate: clean, operator: 'Security Operator' }),
            }).catch(() => {});
          }
          setDossierPlate((prev) => (prev ? { ...prev, plate: clean } : null));
        }}
      />

      {/* Incident Forensic Investigation Modal */}
      <InvestigationModal
        isOpen={!!investigatingIncident}
        onClose={() => setInvestigatingIncident(null)}
        incident={investigatingIncident}
        allCameras={cameras}
        onSelectPlate={(plate) => setDossierPlate({ plate })}
        onReplayIncident={(camId, time, title) => handleJumpToFootage(camId, time, title)}
      />

      {/* Latency Measurement Raw Audit Log Modal */}
      {showLatencyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
          <div className="w-full max-w-2xl rounded-2xl border border-neutral-800 bg-neutral-900 p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3 mb-4">
              <div>
                <h3 className="text-sm font-bold text-neutral-100">Measured Event-to-Alert Latency Audit Log</h3>
                <p className="text-xs text-neutral-400 mt-0.5">
                  PRD Section 20 Target: &le; 2000 ms. Measured from frame bounding-box detection to alert persistence & UI presentation.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowLatencyModal(false)}
                className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-800 hover:text-white"
              >
                ✕
              </button>
            </div>

            <div className="mb-4 grid grid-cols-3 gap-3 text-center">
              <div className="rounded-xl border border-neutral-800 bg-neutral-950/60 p-3">
                <span className="text-[10px] text-neutral-400 uppercase font-semibold block">Total Events Audited</span>
                <span className="text-lg font-mono font-bold text-neutral-100">{latencyMetrics.count}</span>
              </div>
              <div className="rounded-xl border border-neutral-800 bg-neutral-950/60 p-3">
                <span className="text-[10px] text-neutral-400 uppercase font-semibold block">Median Latency</span>
                <span className="text-lg font-mono font-bold text-cyan-400">
                  {latencyMetrics.median !== null ? `${latencyMetrics.median} ms` : 'n/a'}
                </span>
              </div>
              <div className="rounded-xl border border-neutral-800 bg-neutral-950/60 p-3">
                <span className="text-[10px] text-neutral-400 uppercase font-semibold block">P95 Latency</span>
                <span className="text-lg font-mono font-bold text-cyan-400">
                  {latencyMetrics.p95 !== null ? `${latencyMetrics.p95} ms` : 'n/a'}
                </span>
              </div>
            </div>

            <div className="max-h-72 overflow-y-auto font-mono text-xs border border-neutral-800 rounded-lg">
              <table className="w-full text-left">
                <thead className="bg-neutral-800/80 text-neutral-300 text-[11px] sticky top-0">
                  <tr>
                    <th className="p-2">Time</th>
                    <th className="p-2">Rule / Event</th>
                    <th className="p-2">Camera</th>
                    <th className="p-2 text-right">Measured Latency</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-800">
                  {rawLatencyLogs.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="p-4 text-center text-neutral-500 font-sans">
                        No alert events generated yet in this session.
                      </td>
                    </tr>
                  ) : (
                    rawLatencyLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-neutral-800/40">
                        <td className="p-2 text-neutral-400">{log.humanTime}</td>
                        <td className="p-2 text-neutral-200">{log.rule}</td>
                        <td className="p-2 text-neutral-400">{log.cameraName}</td>
                        <td className="p-2 text-right font-bold text-cyan-400">{log.latencyMs} ms</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setShowLatencyModal(false)}
                className="rounded-lg bg-neutral-800 px-4 py-2 text-xs font-semibold text-neutral-200 hover:bg-neutral-700 transition-colors"
              >
                Close Audit Log
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Persistent AI Command Bar */}
      {activeTab !== 'command' && (
        <CommandBar
          cameras={cameras}
          alerts={alerts}
          onExecuteQuery={(q) => {
            setPendingCommandQuery(q);
            setActiveTab('command');
          }}
          onOpenCommandCenter={() => setActiveTab('command')}
        />
      )}
    </div>
  );
}

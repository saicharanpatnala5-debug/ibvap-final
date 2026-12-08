import React, { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Camera,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { AlertIncident, CameraFeedItem } from '../types';
import { CameraFeed } from './CameraFeed';
import { partitionCamerasByHealth } from '../services/cameraHydration';

interface CameraGridProps {
  cameras: CameraFeedItem[];
  alerts?: AlertIncident[];
  onUpdateCamera: (updated: CameraFeedItem) => void;
  onRemoveCamera: (id: string) => void;
  onRelinkCamera?: (cameraId: string, file: File) => Promise<void> | void;
  onRetryCamera?: (cameraId: string) => Promise<void> | void;
  onArchiveCamera?: (cameraId: string, archived: boolean) => Promise<void> | void;
  relinkingCameraIds?: Record<string, boolean>;
  retryingCameraIds?: Record<string, boolean>;
  relinkErrors?: Record<string, string>;
  onAlertGenerated: (alert: AlertIncident) => void;
  onSelectPlate: (plate: string, cropUrl?: string) => void;
  onPlateDetected?: (info: any) => void;
  onOpenAddCamera: () => void;
  onAskAI?: (prompt: string, attachment?: any) => void;
  reducedMotion?: boolean;
  seekTarget?: { cameraId: string; time: number } | null;
  onMetricsUpdate?: (metrics: {
    cameraId: string;
    analysisFps: number;
    detectionLatencyMs: number;
    streamState: 'HEALTHY' | 'DEGRADED' | 'OFFLINE';
  }) => void;
}

export const CameraGrid: React.FC<CameraGridProps> = ({
  cameras,
  alerts = [],
  onUpdateCamera,
  onRemoveCamera,
  onRelinkCamera,
  onRetryCamera,
  onArchiveCamera,
  relinkingCameraIds = {},
  retryingCameraIds = {},
  relinkErrors = {},
  onAlertGenerated,
  onSelectPlate,
  onPlateDetected,
  onOpenAddCamera,
  onAskAI,
  reducedMotion = false,
  seekTarget,
  onMetricsUpdate,
}) => {
  const [layoutColumns, setLayoutColumns] = useState<'auto' | '1' | '2' | '3'>('auto');
  const [showArchivedDrawer, setShowArchivedDrawer] = useState<boolean>(false);

  // Completely empty workspace (clean startup / reset)
  if (cameras.length === 0) {
    return (
      <div
        id="camera-empty-state"
        className="flex flex-col items-center justify-center rounded-2xl border border-neutral-800/80 bg-neutral-900/60 p-12 sm:p-20 text-center text-neutral-100 shadow-xl"
      >
        <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-neutral-800 border border-neutral-700/60 text-amber-400 mb-6 shadow-md">
          <Camera className="h-8 w-8" />
        </div>

        <h2 className="text-xl font-bold tracking-tight sm:text-2xl text-neutral-100">
          Upload footage or connect a camera to begin
        </h2>
        <p className="mt-2 max-w-md text-sm text-neutral-400">
          IBVAP processes video feeds using real-time AI object detection, ANPR, and configurable virtual fence tripwires.
        </p>

        <div className="mt-8 flex flex-col sm:flex-row items-center gap-3">
          <button
            id="empty-add-camera-btn"
            type="button"
            onClick={onOpenAddCamera}
            className="flex items-center gap-2 rounded-xl bg-amber-500 px-5 py-3 text-sm font-semibold text-neutral-950 hover:bg-amber-400 transition-colors shadow-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
          >
            <Plus className="h-5 w-5" />
            + Add Camera Feed
          </button>
        </div>

        <div className="mt-10 grid grid-cols-1 sm:grid-cols-3 gap-4 max-w-2xl text-left">
          <div className="rounded-xl border border-neutral-800 bg-neutral-950/40 p-4">
            <span className="text-xs font-semibold text-neutral-200 block mb-1">
              File Ingestion
            </span>
            <p className="text-xs text-neutral-400">
              Upload local CCTV recordings (.mp4, .webm, .mov) with full frame-stepping & playback scrubbing.
            </p>
          </div>
          <div className="rounded-xl border border-neutral-800 bg-neutral-950/40 p-4">
            <span className="text-xs font-semibold text-neutral-200 block mb-1">
              RTSP & IP Streams
            </span>
            <p className="text-xs text-neutral-400">
              Connect network surveillance camera streams directly via IP or HTTP/HLS protocols.
            </p>
          </div>
          <div className="rounded-xl border border-neutral-800 bg-neutral-950/40 p-4">
            <span className="text-xs font-semibold text-neutral-200 block mb-1">
              Test Presets Included
            </span>
            <p className="text-xs text-neutral-400">
              Instant 1-click test feeds available in the modal if you do not have local surveillance files ready.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const { readyFeeds, unavailableFeeds, archivedOrFixtureFeeds } = partitionCamerasByHealth(cameras);

  // Grid layout class determination strictly for usable Active Video Feeds
  let gridClass = 'grid grid-cols-1 gap-6';
  if (layoutColumns === '1') {
    gridClass = 'grid grid-cols-1 gap-6';
  } else if (layoutColumns === '2') {
    gridClass = 'grid grid-cols-1 lg:grid-cols-2 gap-6';
  } else if (layoutColumns === '3') {
    gridClass = 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6';
  } else {
    if (readyFeeds.length === 1) gridClass = 'grid grid-cols-1 gap-6';
    else gridClass = 'grid grid-cols-1 lg:grid-cols-2 gap-6';
  }

  return (
    <div id="camera-grid-section" className="space-y-6 pb-28">
      {/* 1. Active Video Feeds (usable, verified sources ONLY) */}
      <section id="active-feeds-section" className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium uppercase tracking-wider text-neutral-400">
              Active Video Feeds ({readyFeeds.length})
            </span>
          </div>

          <div className="flex items-center gap-2">
            <div className="hidden sm:flex items-center rounded-lg border border-neutral-800 bg-neutral-950 p-0.5 text-xs text-neutral-400">
              <button
                id="grid-layout-auto"
                type="button"
                onClick={() => setLayoutColumns('auto')}
                className={`rounded px-2.5 py-1 ${
                  layoutColumns === 'auto'
                    ? 'bg-neutral-800 text-white font-medium'
                    : 'hover:text-neutral-200'
                }`}
              >
                Auto Grid
              </button>
              <button
                id="grid-layout-1col"
                type="button"
                onClick={() => setLayoutColumns('1')}
                className={`rounded px-2.5 py-1 ${
                  layoutColumns === '1'
                    ? 'bg-neutral-800 text-white font-medium'
                    : 'hover:text-neutral-200'
                }`}
              >
                Single Feed
              </button>
              <button
                id="grid-layout-2col"
                type="button"
                onClick={() => setLayoutColumns('2')}
                className={`rounded px-2.5 py-1 ${
                  layoutColumns === '2'
                    ? 'bg-neutral-800 text-white font-medium'
                    : 'hover:text-neutral-200'
                }`}
              >
                2 Columns
              </button>
            </div>

            <button
              id="grid-add-camera-btn"
              type="button"
              onClick={onOpenAddCamera}
              className="flex items-center gap-1.5 rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-750 hover:text-white"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Feed
            </button>
          </div>
        </div>

        {readyFeeds.length === 0 ? (
          <div
            id="camera-active-empty-state"
            className="flex flex-col items-center justify-center rounded-2xl border border-neutral-800/80 bg-neutral-900/50 p-10 text-center"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-neutral-800 border border-neutral-700/60 text-amber-400 mb-3">
              <Camera className="h-6 w-6" />
            </div>
            <h3 className="text-base font-semibold text-neutral-100">
              No active video feeds ready for live monitoring
            </h3>
            <p className="mt-1.5 max-w-lg text-xs text-neutral-400">
              Upload new footage, connect a reachable RTSP/HTTP camera stream, or relink an expired feed below.
              Historical database records remain preserved.
            </p>
            <button
              id="empty-add-camera-btn"
              type="button"
              onClick={onOpenAddCamera}
              className="mt-5 flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 text-xs font-semibold text-neutral-950 hover:bg-amber-400 transition-colors"
            >
              <Plus className="h-4 w-4" />
              + Add Camera Feed
            </button>
          </div>
        ) : (
          <div id="active-feeds-grid" className={gridClass}>
            {readyFeeds.map((camera) => (
              <CameraFeed
                key={camera.id}
                camera={camera}
                alerts={alerts.filter((a) => a.cameraId === camera.id)}
                onUpdateCamera={onUpdateCamera}
                onRemoveCamera={onRemoveCamera}
                onAlertGenerated={onAlertGenerated}
                onSelectPlate={onSelectPlate}
                onPlateDetected={onPlateDetected}
                onAskAI={onAskAI}
                reducedMotion={reducedMotion}
                seekToTime={seekTarget?.cameraId === camera.id ? seekTarget.time : undefined}
                onMetricsUpdate={onMetricsUpdate}
              />
            ))}
          </div>
        )}
      </section>

      {/* 2. Unavailable & Recovery Feeds */}
      {unavailableFeeds.length > 0 && (
        <section
          id="unavailable-feeds-section"
          className="rounded-2xl border border-neutral-800 bg-neutral-900/40 p-4 sm:p-5 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-400" />
              <span className="text-xs font-semibold uppercase tracking-wider text-neutral-300">
                Unavailable & Recovery Feeds ({unavailableFeeds.length})
              </span>
            </div>
            <span className="text-[11px] text-neutral-400">
              Excluded from active AI inference and live feed count until restored
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {unavailableFeeds.map((cam) => {
              const isRelink = cam.healthClassification === 'RELINK_REQUIRED';
              const isBusyRelink = Boolean(relinkingCameraIds[cam.id]);
              const isBusyRetry = Boolean(retryingCameraIds[cam.id]);
              const errMsg = relinkErrors[cam.id];
              return (
                <div
                  key={cam.id}
                  id={`camera-feed-card-${cam.id}`}
                  data-feed-status={cam.healthClassification || 'UNAVAILABLE'}
                  className="rounded-xl border border-neutral-800 bg-neutral-950/70 p-4 flex flex-col justify-between gap-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="text-sm font-semibold text-neutral-100 truncate">
                          {cam.name}
                        </h4>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold border ${
                            isRelink
                              ? 'bg-amber-950/70 border-amber-700/70 text-amber-300'
                              : 'bg-rose-950/70 border-rose-700/70 text-rose-300'
                          }`}
                        >
                          {isRelink ? 'Relink Required' : 'Stream Unavailable'}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-neutral-400 truncate">
                        {cam.sourceType === 'file'
                          ? `File: ${cam.fileName || 'Local upload'}`
                          : `Stream: ${cam.sourceUrl || 'Unknown endpoint'}`}
                        {' • '}
                        <span className="font-mono text-neutral-500">{cam.id}</span>
                      </p>
                    </div>

                    {onArchiveCamera && (
                      <button
                        id={`archive-feed-btn-${cam.id}`}
                        type="button"
                        onClick={() => onArchiveCamera(cam.id, true)}
                        className="shrink-0 flex items-center gap-1 rounded-lg border border-neutral-700 bg-neutral-900 px-2.5 py-1 text-[11px] font-medium text-neutral-300 hover:bg-neutral-800 hover:text-white"
                        title="Remove from active workspace while keeping historical records in database"
                      >
                        <Archive className="h-3 w-3" />
                        <span>Remove from Workspace</span>
                      </button>
                    )}
                  </div>

                  <p className="text-xs text-neutral-300 bg-neutral-900/90 border border-neutral-800/80 rounded-lg px-3 py-2">
                    {cam.healthReason ||
                      (isRelink
                        ? 'Legacy temporary browser URL expired. Original file cannot be recovered from server storage and must be re-uploaded.'
                        : `Unable to load media stream (${cam.sourceUrl}).`)}
                  </p>

                  {errMsg && (
                    <p className="text-[11px] text-rose-300">{errMsg}</p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    {cam.sourceType === 'file' && onRelinkCamera ? (
                      <div className="flex items-center gap-2">
                        <input
                          id={`relink-file-input-${cam.id}`}
                          type="file"
                          accept=".mp4,.webm,.mov,.m4v,video/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) {
                              onRelinkCamera(cam.id, f);
                            }
                            e.target.value = '';
                          }}
                        />
                        <label
                          id={`relink-upload-btn-${cam.id}`}
                          htmlFor={`relink-file-input-${cam.id}`}
                          className={`inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-neutral-950 hover:bg-amber-400 cursor-pointer transition-colors ${
                            isBusyRelink ? 'opacity-60 pointer-events-none' : ''
                          }`}
                        >
                          <Upload className="h-3.5 w-3.5" />
                          <span>{isBusyRelink ? 'Uploading...' : 'Re-upload / Relink Video'}</span>
                        </label>
                      </div>
                    ) : (
                      onRetryCamera && (
                        <button
                          id={`retry-stream-btn-${cam.id}`}
                          type="button"
                          disabled={isBusyRetry}
                          onClick={() => onRetryCamera(cam.id)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700 disabled:opacity-60"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${isBusyRetry ? 'animate-spin' : ''}`} />
                          <span>{isBusyRetry ? 'Checking...' : 'Retry Connection'}</span>
                        </button>
                      )
                    )}

                    <button
                      id={`remove-cam-btn-${cam.id}`}
                      type="button"
                      onClick={() => onRemoveCamera(cam.id)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-neutral-500 hover:text-rose-400 hover:bg-neutral-900"
                      title="Delete camera record permanently (archives COMPLETED runs)"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>Delete Record</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 3. Archived & Synthetic Test Fixtures (collapsed by default) */}
      {archivedOrFixtureFeeds.length > 0 && (
        <section
          id="archived-fixtures-section"
          className="rounded-2xl border border-neutral-800/80 bg-neutral-950/60 p-4"
        >
          <button
            id="toggle-archived-fixtures-btn"
            type="button"
            onClick={() => setShowArchivedDrawer((prev) => !prev)}
            className="flex w-full items-center justify-between text-left"
          >
            <div className="flex items-center gap-2">
              {showArchivedDrawer ? (
                <ChevronDown className="h-4 w-4 text-neutral-400" />
              ) : (
                <ChevronRight className="h-4 w-4 text-neutral-400" />
              )}
              <span className="text-xs font-semibold uppercase tracking-wider text-neutral-400">
                Archived & Test Fixtures ({archivedOrFixtureFeeds.length})
              </span>
            </div>
            <span className="text-[11px] text-neutral-500">
              Preserved in database history · Excluded from live feeds & AI initialization
            </span>
          </button>

          {showArchivedDrawer && (
            <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {archivedOrFixtureFeeds.map((cam) => (
                <div
                  key={cam.id}
                  id={`archived-fixture-card-${cam.id}`}
                  data-feed-status="ARCHIVED_TEST_FIXTURE"
                  className="rounded-lg border border-neutral-800 bg-neutral-900/60 px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-neutral-200 truncate">{cam.name}</span>
                      <span className="rounded bg-neutral-800 border border-neutral-700 px-1.5 py-0.5 text-[10px] font-mono text-neutral-400">
                        {cam.isTestFixture ? 'Test Fixture' : 'Archived'}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-neutral-500 truncate">
                      {cam.sourceOrigin || 'PRESERVED'} · <span className="font-mono">{cam.id}</span>
                    </p>
                  </div>
                  {!cam.isTestFixture && cam.archived && onArchiveCamera && (
                    <button
                      id={`restore-feed-btn-${cam.id}`}
                      type="button"
                      onClick={() => onArchiveCamera(cam.id, false)}
                      className="shrink-0 inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-[11px] text-neutral-200 hover:bg-neutral-700"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Restore</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
};

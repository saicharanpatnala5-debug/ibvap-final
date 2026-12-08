import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { app, enrichTelemetryContext, AnalysisContextError } from '../server';

describe('Authoritative Copilot & Gateway DB Context Propagation', () => {
  let coreServer: http.Server;
  let coreUrl: string;
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let tempCacheDir: string;
  let prevCoreEnv: string | undefined;

  const camARun = {
    analysisId: 'run-cam-a',
    cameraId: 'cam-a',
    cameraName: 'Gate Alpha',
    clipHash: '1111222233334444',
    clipName: 'clip_alpha.mp4',
    status: 'COMPLETED',
    totalVehicles: 4,
    totalPedestrians: 2,
    movingCount: 3,
    stationaryCount: 1,
    classBreakdown: { car: 3, two_wheeler: 1, pedestrian: 2, totalTracks: 6 },
    plateObservations: [
      { plate: 'DL01AB1234', confidence: 97.2, isValidFormat: true, objectClass: 'car', trackId: 1 },
    ],
    timingMetrics: { durationSec: 9.0, totalFrames: 2 },
  };

  const camBIncompleteRun = {
    analysisId: 'run-cam-b-inc',
    cameraId: 'cam-b',
    cameraName: 'Gate Beta',
    clipHash: '9999888877776666',
    status: 'INCOMPLETE',
    totalVehicles: 99,
    totalPedestrians: 0,
  };

  beforeAll(async () => {
    tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibvap-cache-'));
    fs.writeFileSync(
      path.join(tempCacheDir, '1111222233334444.json'),
      JSON.stringify({
        videoId: '1111222233334444',
        frames: [
          { timestamp: 1.0, objects: [{ id: 1, class: 'car' }] },
          { timestamp: 5.0, objects: [{ id: 1, class: 'car' }, { id: 2, class: 'person' }] },
        ],
      })
    );
    // Unrelated cached file that must NEVER be loaded unless clipHash matches it
    fs.writeFileSync(
      path.join(tempCacheDir, 'e96e39cf0232569e.json'),
      JSON.stringify({
        videoId: 'e96e39cf0232569e',
        frames: [{ timestamp: 10.0, objects: [{ id: 1, class: 'car', anpr: { isReadable: true, plateText: 'TN55CZ5446' } }] }],
      })
    );

    coreServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/analyses/run-cam-a') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(camARun));
        return;
      }
      if (url.pathname === '/api/analyses/run-cam-b-inc') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(camBIncompleteRun));
        return;
      }
      if (url.pathname.startsWith('/api/analyses/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (url.pathname === '/api/analyses/by-camera/cam-a') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([camARun]));
        return;
      }
      if (url.pathname === '/api/analyses/by-camera/cam-b') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([camBIncompleteRun]));
        return;
      }
      if (url.pathname === '/api/vehicles') {
        const qCam = url.searchParams.get('cameraId');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            qCam === 'cam-a'
              ? [{ plateNumber: 'DL01AB1234', confidence: 0.972, cameraId: 'cam-a', analysisId: 'run-cam-a', status: 'VALID_FORMAT' }]
              : []
          )
        );
        return;
      }
      if (url.pathname === '/api/alerts') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            { id: 'al-a', cameraId: 'cam-a', title: 'Alpha Breach', severity: 'HIGH', riskScore: 80, status: 'OPEN' },
            { id: 'al-other', cameraId: 'cam-other', title: 'Unrelated Breach', severity: 'CRITICAL', riskScore: 95, status: 'OPEN' },
          ])
        );
        return;
      }
      if (url.pathname === '/api/cameras') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 'cam-a', name: 'Gate Alpha' }, { id: 'cam-b', name: 'Gate Beta' }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => coreServer.listen(0, '127.0.0.1', resolve));
    const coreAddr = coreServer.address() as any;
    coreUrl = `http://127.0.0.1:${coreAddr.port}`;
    prevCoreEnv = process.env.CORE_SERVICE_URL;
    process.env.CORE_SERVICE_URL = coreUrl;

    await new Promise<void>((resolve) => {
      gatewayServer = app.listen(0, '127.0.0.1', resolve);
    });
    const gwAddr = gatewayServer.address() as any;
    gatewayUrl = `http://127.0.0.1:${gwAddr.port}`;
  });

  afterAll(async () => {
    if (prevCoreEnv === undefined) delete process.env.CORE_SERVICE_URL;
    else process.env.CORE_SERVICE_URL = prevCoreEnv;
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
    fs.rmSync(tempCacheDir, { recursive: true, force: true });
  });

  it('fetches authoritative DB run and ignores spoofed frontend completedAnalysis counts and cross-camera alerts', async () => {
    const enriched = await enrichTelemetryContext(
      {
        completedAnalysis: { totalVehicles: 999, totalTracks: 999, confirmedPlates: [{ plate: 'FAKE0000' }] },
        plates: [{ plateNumber: 'FAKE9999' }],
        alerts: [{ id: 'al-other', cameraId: 'cam-other', title: 'Unrelated Breach' }],
      },
      { cameraId: 'cam-a', analysisId: 'run-cam-a', clipHash: '1111222233334444' },
      { coreServiceUrl: coreUrl, analysisCacheDir: tempCacheDir }
    );

    expect(enriched.analysisStatus).toBe('COMPLETED');
    expect(enriched.analysisRun.totalVehicles).toBe(4);
    expect(enriched.frames).toHaveLength(2);
    expect(enriched.alerts).toHaveLength(1);
    expect(enriched.alerts[0].id).toBe('al-a');
    expect(enriched.plates.some((p: any) => p.plateNumber === 'FAKE9999')).toBe(false);
  });

  it('rejects mismatched cameraId ownership with 403 and clipHash mismatch with 400 on POST /api/ai/chat', async () => {
    const resOwnerMismatch = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'explain scene',
        cameraId: 'cam-b',
        analysisId: 'run-cam-a',
      }),
    });
    expect(resOwnerMismatch.status).toBe(403);
    const errBody1 = await resOwnerMismatch.json();
    expect(errBody1.error).toBe('ANALYSIS_CAMERA_MISMATCH');

    const resClipMismatch = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'explain scene',
        cameraId: 'cam-a',
        analysisId: 'run-cam-a',
        clipHash: 'wrong-hash-999',
      }),
    });
    expect(resClipMismatch.status).toBe(400);
    const errBody2 = await resClipMismatch.json();
    expect(errBody2.error).toBe('ANALYSIS_CLIP_MISMATCH');
  });

  it('refuses to fabricate counts or leak cached e96e39cf0232569e clip when active camera is INCOMPLETE', async () => {
    const res = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'how many vehicles were detected?',
        cameraId: 'cam-b',
        analysisId: 'run-cam-b-inc',
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.text).toContain('Completed analysis data is not available for this video yet');
    expect(body.text).not.toContain('TN55CZ5446');
    expect(body.text).not.toContain('32');
    expect(body.text).not.toContain('99');
  });

  it('returns explicit 503 error when Core Service is unreachable for an explicit analysisId', async () => {
    const prev = process.env.CORE_SERVICE_URL;
    process.env.CORE_SERVICE_URL = 'http://127.0.0.1:1'; // closed port
    try {
      const res = await fetch(`${gatewayUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'explain scene',
          cameraId: 'cam-a',
          analysisId: 'run-cam-a',
        }),
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe('CORE_SERVICE_UNAVAILABLE');
    } finally {
      process.env.CORE_SERVICE_URL = prev;
    }
  });

  it('serves identical authoritative answers across repeated calls for cam-a via POST /api/ai/chat', async () => {
    const reqInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'explain what is going on',
        cameraId: 'cam-a',
        analysisId: 'run-cam-a',
        cameraName: 'Gate Alpha',
      }),
    };
    const r1 = await (await fetch(`${gatewayUrl}/api/ai/chat`, reqInit)).json();
    const r2 = await (await fetch(`${gatewayUrl}/api/ai/chat`, reqInit)).json();
    expect(r1.text).toBe(r2.text);
    expect(r1.text).toContain('4 unique vehicles');
    expect(r1.text).toContain('DL01AB1234');
    expect(r1.text).not.toContain('TN55CZ5446');
  });
});

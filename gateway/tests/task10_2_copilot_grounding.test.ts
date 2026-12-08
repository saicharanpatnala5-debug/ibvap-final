import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { app, generateGroundedFallbackResponse } from '../server';

describe('Task 10.2 — Copilot Visual Grounding, Timestamp Alignment & Follow-Up Integrity', () => {
  let mockGeminiServer: http.Server;
  let mockGeminiUrl: string;
  let mockCoreServer: http.Server;
  let mockCoreUrl: string;
  let mockAiServer: http.Server;
  let mockAiUrl: string;
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let tempCacheDir: string;

  let prevCoreEnv: string | undefined;
  let prevAiEnv: string | undefined;
  let prevGeminiKeyEnv: string | undefined;
  let prevLlmBaseUrlEnv: string | undefined;
  let prevAnalysisCacheEnv: string | undefined;

  let capturedGeminiRequests: any[] = [];
  let capturedAiFrameRequests: string[] = [];
  let mockGeminiReplyText = '**Visual observation:**\nVisible frame checked.\n\n**Recorded analysis:**\nTotal matches.\n\n**Discrepancy:**\nNone observed.';

  const clipAHash = 'aaaa1111bbbb2222';
  const clipARun = {
    analysisId: 'run-t102-clip-a',
    cameraId: 'cam-t102-a',
    cameraName: 'Gate Camera A',
    clipHash: clipAHash,
    clipName: 'street_clip_a.mp4',
    status: 'COMPLETED',
    totalVehicles: 32,
    totalPedestrians: 5,
    movingCount: 13,
    stationaryCount: 19,
    classBreakdown: { car: 25, two_wheeler: 6, auto_rickshaw: 1, truck_bus: 0, pedestrian: 5, totalTracks: 37 },
    plateObservations: [
      { plate: 'TN55CZ5446', confidence: 100.0, isValidFormat: true, recognitionState: 'CONFIRMED', objectClass: 'car', trackId: 1, videoTime: 0.6 },
      { plate: 'KA01MW4498', confidence: 99.8, isValidFormat: true, recognitionState: 'CONFIRMED', objectClass: 'car', trackId: 36, videoTime: 4.0 },
      { plate: 'HR51AZ3919', confidence: 100.0, isValidFormat: true, recognitionState: 'CONFIRMED', objectClass: 'car', trackId: 24, videoTime: 7.6 },
    ],
    timingMetrics: { durationSec: 17.87, totalFrames: 90 },
  };

  const makeJpegBase64 = (tagByte: number) =>
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, tagByte & 0xff, 0xff, 0xd9]).toString('base64');

  const frameAt55 = makeJpegBase64(0x55);
  const frameAt100 = makeJpegBase64(0xaa);
  const frameAt120 = makeJpegBase64(0xcc);
  const staleFrame162 = `data:image/jpeg;base64,${makeJpegBase64(0xee)}`;
  const liveFrame23 = `data:image/jpeg;base64,${makeJpegBase64(0x23)}`;

  beforeAll(async () => {
    prevCoreEnv = process.env.CORE_SERVICE_URL;
    prevAiEnv = process.env.AI_SERVICE_URL;
    prevGeminiKeyEnv = process.env.GEMINI_API_KEY;
    prevLlmBaseUrlEnv = process.env.LLM_BASE_URL;
    prevAnalysisCacheEnv = process.env.ANALYSIS_CACHE_DIR;

    tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibvap-t102-cache-'));
    fs.writeFileSync(
      path.join(tempCacheDir, `${clipAHash}.json`),
      JSON.stringify({
        videoId: clipAHash,
        duration: 17.87,
        fps: 30.0,
        frames: [
          {
            timestamp: 2.3,
            objects: [
              { id: 1, class: 'car', bbox: { x: 0.3, y: 0.5, width: 0.25, height: 0.3 }, anpr: { isReadable: true, plateText: 'TN55CZ5446', isValidFormat: true } },
              { id: 12, class: 'person', bbox: { x: 0.1, y: 0.6, width: 0.05, height: 0.12 } },
            ],
          },
          {
            timestamp: 5.5,
            objects: [
              { id: 36, class: 'car', bbox: { x: 0.42, y: 0.6, width: 0.3, height: 0.38 }, anpr: { isReadable: true, plateText: 'KA01MW4498', isValidFormat: true } },
            ],
          },
          {
            timestamp: 10.0,
            objects: [
              { id: 24, class: 'car', bbox: { x: 0.33, y: 0.58, width: 0.29, height: 0.39 }, anpr: { isReadable: true, plateText: 'HR51AZ3919', isValidFormat: true } },
              { id: 95, class: 'car', bbox: { x: 0.64, y: 0.67, width: 0.08, height: 0.23 } },
            ],
          },
          {
            timestamp: 12.0,
            objects: [
              { id: 95, class: 'car', bbox: { x: 0.73, y: 0.64, width: 0.22, height: 0.35 } },
            ],
          },
          {
            timestamp: 16.2,
            objects: [
              { id: 141, class: 'two_wheeler', bbox: { x: 0.4, y: 0.5, width: 0.1, height: 0.2 } },
            ],
          },
        ],
      })
    );

    mockCoreServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === `/api/analyses/${clipARun.analysisId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clipARun));
        return;
      }
      if (url.pathname === `/api/analyses/by-camera/${clipARun.cameraId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([clipARun]));
        return;
      }
      if (url.pathname === '/api/vehicles') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            { plateNumber: 'TN55CZ5446', trackId: 1, timestampInSource: 0.6, confidence: 1.0, cameraId: clipARun.cameraId, analysisId: clipARun.analysisId, status: 'UNREGISTERED' },
            { plateNumber: 'KA01MW4498', trackId: 36, timestampInSource: 4.0, confidence: 0.998, cameraId: clipARun.cameraId, analysisId: clipARun.analysisId, status: 'UNREGISTERED' },
            { plateNumber: 'HR51AZ3919', trackId: 24, timestampInSource: 7.6, confidence: 1.0, cameraId: clipARun.cameraId, analysisId: clipARun.analysisId, status: 'UNREGISTERED' },
          ])
        );
        return;
      }
      if (url.pathname === '/api/alerts') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            { id: 'al-10', cameraId: clipARun.cameraId, title: 'Loitering Near Gate', severity: 'HIGH', riskScore: 82, videoTime: 10.0, status: 'OPEN' },
            { id: 'al-02', cameraId: clipARun.cameraId, title: 'Line Cross', severity: 'LOW', riskScore: 40, videoTime: 2.0, status: 'OPEN' },
          ])
        );
        return;
      }
      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'UP', services: { database: { status: 'UP' } } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
    });

    mockAiServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (url.pathname === `/media/${clipAHash}/frame` || url.pathname === `/media/${clipAHash}.mp4/frame`) {
        capturedAiFrameRequests.push(url.toString());
        const t = parseFloat(url.searchParams.get('t') || '0');
        if (t < 0 || t > 18.0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Requested timestamp outside clip duration.' }));
          return;
        }
        const chosenB64 = Math.abs(t - 5.5) < 1.0 ? frameAt55 : Math.abs(t - 12.0) < 1.0 ? frameAt120 : frameAt100;
        const actualSec = Math.abs(t - 5.5) < 1.0 ? 5.5 : Math.abs(t - 12.0) < 1.0 ? 12.0 : 10.0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            clipHash: clipAHash,
            requestedTimeSec: t,
            actualTimeSec: actualSec,
            durationSec: 17.87,
            frameBase64: `data:image/jpeg;base64,${chosenB64}`,
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Not found' }));
    });

    mockGeminiServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let bodyStr = '';
      req.on('data', (c) => (bodyStr += c));
      req.on('end', () => {
        if (url.pathname.includes('/models') && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-3.5-flash-lite',
                  displayName: 'Gemini 3.5 Flash-Lite',
                  supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
                },
              ],
            })
          );
          return;
        }
        if (url.pathname.includes(':generateContent') || url.pathname.includes(':streamGenerateContent')) {
          const parsedBody = bodyStr ? JSON.parse(bodyStr) : {};
          capturedGeminiRequests.push(parsedBody);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: mockGeminiReplyText }] }, finishReason: 'STOP' }],
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockCoreServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => mockAiServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => mockGeminiServer.listen(0, '127.0.0.1', () => r()));

    mockCoreUrl = `http://127.0.0.1:${(mockCoreServer.address() as any).port}`;
    mockAiUrl = `http://127.0.0.1:${(mockAiServer.address() as any).port}`;
    mockGeminiUrl = `http://127.0.0.1:${(mockGeminiServer.address() as any).port}`;

    process.env.CORE_SERVICE_URL = mockCoreUrl;
    process.env.AI_SERVICE_URL = mockAiUrl;
    process.env.ANALYSIS_CACHE_DIR = tempCacheDir;

    await new Promise<void>((r) => {
      gatewayServer = app.listen(0, '127.0.0.1', () => r());
    });
    gatewayUrl = `http://127.0.0.1:${(gatewayServer.address() as any).port}`;

    // Connect mocked Gemini once
    const setRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: 'AQ.TestTask102Key_123456',
        provider: 'gemini',
        baseUrl: mockGeminiUrl,
        model: 'gemini-3.5-flash-lite',
      }),
    });
    expect(setRes.status).toBe(200);
  });

  afterAll(async () => {
    await fetch(`${gatewayUrl}/api/ai/remove-key`, { method: 'POST' });
    if (prevCoreEnv === undefined) delete process.env.CORE_SERVICE_URL;
    else process.env.CORE_SERVICE_URL = prevCoreEnv;
    if (prevAiEnv === undefined) delete process.env.AI_SERVICE_URL;
    else process.env.AI_SERVICE_URL = prevAiEnv;
    if (prevGeminiKeyEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKeyEnv;
    if (prevLlmBaseUrlEnv === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = prevLlmBaseUrlEnv;
    if (prevAnalysisCacheEnv === undefined) delete process.env.ANALYSIS_CACHE_DIR;
    else process.env.ANALYSIS_CACHE_DIR = prevAnalysisCacheEnv;

    await new Promise<void>((r) => gatewayServer.close(() => r()));
    await new Promise<void>((r) => mockCoreServer.close(() => r()));
    await new Promise<void>((r) => mockAiServer.close(() => r()));
    await new Promise<void>((r) => mockGeminiServer.close(() => r()));
    fs.rmSync(tempCacheDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    capturedGeminiRequests = [];
    capturedAiFrameRequests = [];
  });

  it('Req 1 & 6: Question about "10 seconds" while stale frame is 16.2s discards 16.2s, extracts 10.0s frame, and aligns telemetry to 10.0s', async () => {
    const res = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'What happened at 10 seconds?',
        frameBase64: staleFrame162,
        currentTime: 16.2,
        cameraId: clipARun.cameraId,
        analysisId: clipARun.analysisId,
        clipHash: clipAHash,
        cameraName: clipARun.cameraName,
        context: {
          cameraId: clipARun.cameraId,
          analysisId: clipARun.analysisId,
          clipHash: clipAHash,
          videoTime: 16.2,
          entities: [{ id: 141, class: 'two_wheeler' }], // Wrong time (16.2s)!
        },
        stream: false,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();

    // Must NOT report 16.2s when 10 seconds was requested!
    expect(body.frameTimestampSec).toBeCloseTo(10.0, 1);
    expect(body.requestedTimestampSec).toBeCloseTo(10.0, 1);
    expect(capturedAiFrameRequests.length).toBeGreaterThanOrEqual(1);

    const sentReq = capturedGeminiRequests[capturedGeminiRequests.length - 1];
    const parts = sentReq?.contents?.[0]?.parts || [];
    const inlineImg = parts.find((p: any) => p.inlineData);
    expect(inlineImg?.inlineData?.data).toBe(frameAt100);
    expect(inlineImg?.inlineData?.data).not.toBe(makeJpegBase64(0xee));

    const sysText = capturedGeminiRequests[capturedGeminiRequests.length - 1]?.systemInstruction?.parts?.[0]?.text || '';
    // Time-aligned tracks for 10.0s are #24 (HR51AZ3919) and #95, NOT #141 (16.2s)
    expect(sysText).toContain('HR51AZ3919');
    expect(sysText).toContain('(#24, #95)');
    expect(sysText).not.toContain('"id": 141');
    expect(sysText).toContain('Visual observation');
    expect(sysText).toContain('Recorded analysis');
    expect(sysText).toContain('Discrepancy');
  });

  it('Req 2: Recognizes "5.5s", "00:10", and "12 seconds" and requests exact aligned frames & detections', async () => {
    const r55 = await (
      await fetch(`${gatewayUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'What happened at 5.5s?',
          cameraId: clipARun.cameraId,
          analysisId: clipARun.analysisId,
          clipHash: clipAHash,
          stream: false,
        }),
      })
    ).json();
    expect(r55.frameTimestampSec).toBeCloseTo(5.5, 1);
    const sys55 = capturedGeminiRequests[0]?.systemInstruction?.parts?.[0]?.text || '';
    expect(sys55).toContain('KA01MW4498');
    expect(sys55).toContain('#36');

    const rColon = await (
      await fetch(`${gatewayUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Describe the scene at 00:10.',
          cameraId: clipARun.cameraId,
          analysisId: clipARun.analysisId,
          clipHash: clipAHash,
          stream: false,
        }),
      })
    ).json();
    expect(rColon.frameTimestampSec).toBeCloseTo(10.0, 1);

    const r12 = await (
      await fetch(`${gatewayUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'What vehicles were visible at 12 seconds?',
          cameraId: clipARun.cameraId,
          analysisId: clipARun.analysisId,
          clipHash: clipAHash,
          stream: false,
        }),
      })
    ).json();
    expect(r12.frameTimestampSec).toBeCloseTo(12.0, 1);
    const sys12 = capturedGeminiRequests[2]?.systemInstruction?.parts?.[0]?.text || '';
    expect(sys12).toContain('#95');
  });

  it('Req 3: Rejects out-of-range timestamps cleanly without substituting live/current playback frames', async () => {
    const res = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'What happened at 45 seconds?',
        frameBase64: staleFrame162,
        currentTime: 16.2,
        cameraId: clipARun.cameraId,
        analysisId: clipARun.analysisId,
        clipHash: clipAHash,
        stream: false,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(capturedGeminiRequests).toHaveLength(0);
    expect(body.frameTimestampSec).toBeNull();
    expect(body.text).toMatch(/outside|could not be analyzed|duration/i);
    expect(body.text).toContain('17.9s');
  });

  it('Req 4, 7 & 8: Current-frame queries preserve frozen timestamp, enforce DB totals, flag invented track IDs, and handle whole-clip honesty', async () => {
    mockGeminiReplyText = 'At 2.3s I see Track #1 and hallucinated Track #999.';
    const res = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Describe what is visible in the current camera frame.',
        frameBase64: liveFrame23,
        currentTime: 2.3,
        cameraId: clipARun.cameraId,
        analysisId: clipARun.analysisId,
        clipHash: clipAHash,
        stream: false,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.frameTimestampSec).toBe(2.3);
    expect(body.unverifiedTrackIds).toContain(999);
    expect(body.text).toContain('#999 is not verified in the stored analysis');

    const sysText = capturedGeminiRequests[0]?.systemInstruction?.parts?.[0]?.text || '';
    expect(sysText).toContain('"totalVehicles": 32');
    expect(sysText).toContain('"totalPedestrians": 5');
    expect(sysText).toContain('"videoTime": "2.3s"');
    expect(sysText).toContain('#1, #12');
    expect(sysText).toContain('Never invent');
    expect(sysText).toContain('verifiedFrameTracks');

    mockGeminiReplyText = '**Visual observation:** Clip summary checked.\n\n**Recorded analysis:** 32 unique vehicles.';
    const wholeRes = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Explain the whole scene in this clip.',
        cameraId: clipARun.cameraId,
        analysisId: clipARun.analysisId,
        clipHash: clipAHash,
        stream: false,
      }),
    });
    expect(wholeRes.status).toBe(200);
    const wholeSys = capturedGeminiRequests[1]?.systemInstruction?.parts?.[0]?.text || '';
    expect(wholeSys).toContain('timelineDigest');
    expect(wholeSys).toContain('WHOLE-CLIP');
  });

  it('Req 9: Follow-up correction "This is not accurate information" is acknowledged without regenerating an unrelated frame count', async () => {
    const res = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'This is not accurate information.',
        history: [
          { sender: 'user', text: 'What happened at 10 seconds?' },
          { sender: 'assistant', text: 'I see 6 vehicles in this frame.' },
        ],
        cameraId: clipARun.cameraId,
        analysisId: clipARun.analysisId,
        clipHash: clipAHash,
        stream: false,
      }),
    });
    expect(res.status).toBe(200);
    const sysText = capturedGeminiRequests[0]?.systemInstruction?.parts?.[0]?.text || '';
    expect(sysText.toLowerCase()).toContain('correction');
    expect(sysText.toLowerCase()).toContain('acknowledge');
    expect(sysText.toLowerCase()).toContain('clarification');

    const offRes = generateGroundedFallbackResponse('This is not accurate information.', {
      cameraId: clipARun.cameraId,
      analysisRun: clipARun,
    });
    expect(offRes.toLowerCase()).toMatch(/sorry|acknowledge|inaccurate|clarif/);
    expect(offRes).not.toContain('Motion summary recorded');
  });
});

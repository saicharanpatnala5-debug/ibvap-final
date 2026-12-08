import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DEFAULT_MODELS,
  GEMINI_DISCOVERY_TIMEOUT_MS,
  GEMINI_PROBE_TIMEOUT_MS,
  GEMINI_TOTAL_VERIFY_TIMEOUT_MS,
  cleanKey,
  redactSecrets,
  classifyGeminiError,
  isRetiredOrSpecializedGeminiModel,
  discoverGeminiModels,
  probeProvider,
} from '../llmProvider';
import {
  app,
  PREFERRED_GEMINI_MODELS,
  verifyAndSelectGeminiModel,
} from '../server';

describe('Task 10 — Gemini Key Configuration, Model Discovery & Online Copilot', () => {
  let mockGeminiServer: http.Server;
  let mockGeminiUrl: string;
  let mockCoreServer: http.Server;
  let mockCoreUrl: string;
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let tempCacheDir: string;

  let prevCoreEnv: string | undefined;
  let prevGeminiKeyEnv: string | undefined;
  let prevGeminiModelEnv: string | undefined;
  let prevLlmBaseUrlEnv: string | undefined;
  let prevAnalysisCacheEnv: string | undefined;

  // Controllable mock Gemini behavior per test
  let mockMode:
    | 'ok'
    | 'invalid_key'
    | 'quota_exceeded'
    | 'model_unavailable_empty'
    | 'inference_500'
    | 'secret_echo_error'
    | 'hang_discovery'
    | 'hang_probe_38_only'
    | 'hang_all_probes' = 'ok';
  let capturedHeaders: http.IncomingHttpHeaders[] = [];
  let capturedGenerateBodies: any[] = [];
  let capturedPaths: string[] = [];

  const camARun = {
    analysisId: 'run-task10-a',
    cameraId: 'cam-task10-a',
    cameraName: 'Street Cam 1',
    clipHash: 'aa11bb22cc33dd44',
    clipName: 'traffic_street.mp4',
    status: 'COMPLETED',
    totalVehicles: 5,
    totalPedestrians: 2,
    movingCount: 4,
    stationaryCount: 1,
    classBreakdown: { car: 3, motorcycle: 1, auto_rickshaw: 1, pedestrian: 2, totalTracks: 7 },
    plateObservations: [
      { plate: 'TN55CZ5446', confidence: 100.0, isValidFormat: true, objectClass: 'car', trackId: 1 },
      { plate: 'KA01MW4498', confidence: 99.8, isValidFormat: true, objectClass: 'car', trackId: 2 },
    ],
    timingMetrics: { durationSec: 16.0, totalFrames: 4 },
  };

  beforeAll(async () => {
    prevCoreEnv = process.env.CORE_SERVICE_URL;
    prevGeminiKeyEnv = process.env.GEMINI_API_KEY;
    prevGeminiModelEnv = process.env.GEMINI_MODEL;
    prevLlmBaseUrlEnv = process.env.LLM_BASE_URL;
    prevAnalysisCacheEnv = process.env.ANALYSIS_CACHE_DIR;

    tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibvap-t10-cache-'));
    fs.writeFileSync(
      path.join(tempCacheDir, `${camARun.clipHash}.json`),
      JSON.stringify({
        videoId: camARun.clipHash,
        frames: [
          {
            timestamp: 10.6,
            objects: [
              { id: 1, class: 'car', direction: 'East', anpr: { isReadable: true, plateText: 'TN55CZ5446' } },
              { id: 2, class: 'car', direction: 'West', anpr: { isReadable: true, plateText: 'KA01MW4498' } },
            ],
          },
        ],
      })
    );

    mockCoreServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === `/api/analyses/${camARun.analysisId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(camARun));
        return;
      }
      if (url.pathname === `/api/analyses/by-camera/${camARun.cameraId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([camARun]));
        return;
      }
      if (url.pathname.startsWith('/api/analyses/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'UP', services: { database: { status: 'UP' } } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    });

    await new Promise<void>((resolve) => {
      mockCoreServer.listen(0, '127.0.0.1', () => {
        const addr = mockCoreServer.address() as any;
        mockCoreUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    mockGeminiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      capturedPaths.push(url.pathname);
      capturedHeaders.push(req.headers);

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf-8');
      let parsedBody: any = null;
      try {
        parsedBody = bodyStr ? JSON.parse(bodyStr) : null;
      } catch {}

      if (mockMode === 'invalid_key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 401,
              message: 'API key not valid. Please pass a valid API key.',
              status: 'UNAUTHENTICATED',
            },
          })
        );
        return;
      }

      if (mockMode === 'secret_echo_error') {
        const leakedHeader = String(req.headers['x-goog-api-key'] || '');
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 403,
              message: `Permission denied for key ${leakedHeader}`,
              status: 'PERMISSION_DENIED',
            },
          })
        );
        return;
      }

      if (mockMode === 'quota_exceeded') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              message: 'Quota exceeded for quota metric GenerateContent requests.',
              status: 'RESOURCE_EXHAUSTED',
            },
          })
        );
        return;
      }

      // Dynamic Model List endpoint
      if (url.pathname.endsWith('/models') && req.method === 'GET') {
        if (mockMode === 'hang_discovery') {
          await new Promise((r) => setTimeout(r, 2000));
          if (res.writableEnded) return;
        }
        if (mockMode === 'model_unavailable_empty') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: 'models/text-embedding-004',
                  displayName: 'Text Embedding 004',
                  supportedGenerationMethods: ['embedContent'],
                },
                {
                  name: 'models/gemini-2.5-flash',
                  displayName: 'Gemini 2.5 Flash (Retired)',
                  supportedGenerationMethods: ['generateContent'],
                },
              ],
            })
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash (Retired)',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/gemini-2.0-flash',
                displayName: 'Gemini 2.0 Flash (Retired)',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/gemini-3.5-flash-lite',
                displayName: 'Gemini 3.5 Flash-Lite',
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/gemini-3.8-flash',
                displayName: 'Gemini 3.8 Flash',
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/gemini-2.5-flash-tts',
                displayName: 'Gemini 2.5 Flash TTS',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Embedding Model',
                supportedGenerationMethods: ['embedContent'],
              },
            ],
          })
        );
        return;
      }

      if (mockMode === 'inference_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: 'Internal backend failure', status: 'INTERNAL' } }));
        return;
      }

      if (url.pathname.includes(':streamGenerateContent')) {
        capturedGenerateBodies.push(parsedBody);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'In this single frame at 10.6s, I observe two vehicles matching TN55CZ5446 and KA01MW4498.' }],
                },
                finishReason: 'STOP',
              },
            ],
          })}\n\n`
        );
        res.end();
        return;
      }

      if (url.pathname.includes(':generateContent')) {
        if (
          mockMode === 'hang_all_probes' ||
          (mockMode === 'hang_probe_38_only' && url.pathname.includes('gemini-3.8-flash'))
        ) {
          await new Promise((r) => setTimeout(r, 2000));
          if (res.writableEnded) return;
        }
        capturedGenerateBodies.push(parsedBody);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Verified response from Gemini 3.8 Flash.' }],
                },
                finishReason: 'STOP',
              },
            ],
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockGeminiServer.listen(0, '127.0.0.1', () => {
        const addr = mockGeminiServer.address() as any;
        mockGeminiUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    process.env.CORE_SERVICE_URL = mockCoreUrl;
    process.env.ANALYSIS_CACHE_DIR = tempCacheDir;

    await new Promise<void>((resolve) => {
      gatewayServer = app.listen(0, '127.0.0.1', () => {
        const addr = gatewayServer.address() as any;
        gatewayUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  beforeEach(async () => {
    mockMode = 'ok';
    capturedHeaders = [];
    capturedGenerateBodies = [];
    capturedPaths = [];
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.LLM_BASE_URL;
    await fetch(`${gatewayUrl}/api/ai/remove-key`, { method: 'POST' });
  });

  afterAll(async () => {
    await fetch(`${gatewayUrl}/api/ai/remove-key`, { method: 'POST' }).catch(() => {});
    if (prevCoreEnv !== undefined) process.env.CORE_SERVICE_URL = prevCoreEnv;
    else delete process.env.CORE_SERVICE_URL;
    if (prevGeminiKeyEnv !== undefined) process.env.GEMINI_API_KEY = prevGeminiKeyEnv;
    else delete process.env.GEMINI_API_KEY;
    if (prevGeminiModelEnv !== undefined) process.env.GEMINI_MODEL = prevGeminiModelEnv;
    else delete process.env.GEMINI_MODEL;
    if (prevLlmBaseUrlEnv !== undefined) process.env.LLM_BASE_URL = prevLlmBaseUrlEnv;
    else delete process.env.LLM_BASE_URL;
    if (prevAnalysisCacheEnv !== undefined) process.env.ANALYSIS_CACHE_DIR = prevAnalysisCacheEnv;
    else delete process.env.ANALYSIS_CACHE_DIR;

    gatewayServer?.close();
    mockGeminiServer?.close();
    mockCoreServer?.close();
    if (tempCacheDir) fs.rmSync(tempCacheDir, { recursive: true, force: true });
  });

  it('Test 1 & 6: missing key stays offline NOT_CONFIGURED and defaults exclude retired Gemini models', async () => {
    expect(DEFAULT_MODELS.gemini).toBe('gemini-3.8-flash');
    expect(PREFERRED_GEMINI_MODELS[0]).toBe('gemini-3.8-flash');
    expect(PREFERRED_GEMINI_MODELS).not.toContain('gemini-2.5-flash');
    expect(PREFERRED_GEMINI_MODELS).not.toContain('gemini-2.0-flash');
    expect(isRetiredOrSpecializedGeminiModel('gemini-2.5-flash')).toBe(true);
    expect(isRetiredOrSpecializedGeminiModel('gemini-2.0-flash')).toBe(true);
    expect(isRetiredOrSpecializedGeminiModel('gemini-1.5-flash')).toBe(true);
    expect(isRetiredOrSpecializedGeminiModel('gemini-3.8-flash')).toBe(false);

    const healthRes = await fetch(`${gatewayUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.gateway).toBe('online');
    expect(health.providerStatus).toBe('NOT_CONFIGURED');
    expect(health.activeProvider).toBe('offline');
    expect(health.verified).toBe(false);
    expect(health.hasGeminiKey).toBe(false);

    const modelsRes = await fetch(`${gatewayUrl}/api/ai/models`);
    const modelsJson = await modelsRes.json();
    expect(modelsJson.configured).toBe(false);
    expect(modelsJson.availableModels).toEqual([]);
  });

  it('Test 2 & 4 & 5: AQ. authorization key is trimmed cleanly, sent via x-goog-api-key (no Bearer), stored only in memory, and dynamically discovers compatible models', async () => {
    const aqKey = 'AQ.TestAuthKey_9876543210_ABCDEFG';
    expect(cleanKey(`  ${aqKey}  `)).toBe(aqKey);

    const saveRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: `  ${aqKey}  `,
        provider: 'gemini',
        baseUrl: mockGeminiUrl,
        remember: true, // Even if a client sends remember=true, Gateway never writes key to disk
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveJson = await saveRes.json();
    expect(saveJson.success).toBe(true);
    expect(saveJson.provider).toBe('gemini');
    expect(saveJson.providerStatus).toBe('CONNECTED');
    expect(saveJson.verified).toBe(true);
    expect(saveJson.model).toBe('gemini-3.8-flash');
    expect(saveJson.savedToDisk).toBe(false);
    expect(saveJson.inMemoryOnly).toBe(true);
    expect(saveJson.latencyMs).toBeGreaterThanOrEqual(1);

    // Confirm no .env.local written on disk
    const envLocalPath = path.resolve(__dirname, '../.env.local');
    expect(fs.existsSync(envLocalPath)).toBe(false);

    // Verify wire protocol headers sent by official @google/genai SDK
    expect(capturedHeaders.length).toBeGreaterThanOrEqual(2);
    for (const h of capturedHeaders) {
      expect(h['x-goog-api-key']).toBe(aqKey);
      expect(h['authorization']).toBeUndefined();
    }

    // Dynamic model discovery filters out retired & non-generateContent models
    const modelsRes = await fetch(`${gatewayUrl}/api/ai/models`);
    const modelsJson = await modelsRes.json();
    const modelIds = modelsJson.availableModels.map((m: any) => m.id);
    expect(modelIds).toContain('gemini-3.8-flash');
    expect(modelIds).toContain('gemini-3.5-flash-lite');
    expect(modelIds).not.toContain('gemini-2.5-flash');
    expect(modelIds).not.toContain('gemini-2.0-flash');
    expect(modelIds).not.toContain('text-embedding-004');
    expect(modelIds).not.toContain('gemini-2.5-flash-tts');
    expect(modelIds[0]).toBe('gemini-3.8-flash');

    const healthRes = await fetch(`${gatewayUrl}/api/health`);
    const health = await healthRes.json();
    expect(health.providerStatus).toBe('CONNECTED');
    expect(health.activeProvider).toBe('gemini');
    expect(health.verified).toBe(true);
    expect(health.hasGeminiKey).toBe(true);
    expect(JSON.stringify(health)).not.toContain(aqKey);
  });

  it('Test 3 & 7: Invalid keys report INVALID_KEY, preserve working connections if present, and redact leaked secrets from all responses', async () => {
    const badKey = 'AQ.SecretInvalidKey_1234567890';
    mockMode = 'secret_echo_error';

    const saveRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: badKey,
        provider: 'gemini',
        baseUrl: mockGeminiUrl,
      }),
    });
    expect(saveRes.status).toBe(400);
    const saveJson = await saveRes.json();
    expect(saveJson.success).toBe(false);
    expect(saveJson.providerStatus).toBe('INVALID_KEY');
    expect(saveJson.error).toBe('INVALID_KEY');
    expect(JSON.stringify(saveJson)).not.toContain(badKey);
    expect(saveJson.message).toContain('[REDACTED_GEMINI_KEY]');

    expect(redactSecrets('fail key=AIzaSyDummySecretValue_123456')).not.toContain('AIzaSyDummySecretValue');

    // Preserve already-working key if a subsequent bad replacement key is submitted
    const workingKey = 'AQ.WorkingKeyPreserved_123456';
    mockMode = 'ok';
    const goodRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: workingKey, provider: 'gemini', baseUrl: mockGeminiUrl }),
    });
    expect(goodRes.status).toBe(200);

    mockMode = 'invalid_key';
    const badReplaceRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'AIzaBadReplacementKey_999', provider: 'gemini', baseUrl: mockGeminiUrl }),
    });
    expect(badReplaceRes.status).toBe(400);
    expect((await badReplaceRes.json()).providerStatus).toBe('INVALID_KEY');
    const stillConnectedHealth = await (await fetch(`${gatewayUrl}/api/health`)).json();
    expect(stillConnectedHealth.providerStatus).toBe('CONNECTED');
    expect(stillConnectedHealth.verified).toBe(true);

    // Env key failure also surfaces INVALID_KEY via /api/health
    await fetch(`${gatewayUrl}/api/ai/remove-key`, { method: 'POST' });
    mockMode = 'invalid_key';
    process.env.GEMINI_API_KEY = badKey;
    process.env.LLM_BASE_URL = mockGeminiUrl;
    await verifyAndSelectGeminiModel(badKey, undefined, mockGeminiUrl);

    const health = await (await fetch(`${gatewayUrl}/api/health`)).json();
    expect(health.providerStatus).toBe('INVALID_KEY');
    expect(health.activeProvider).toBe('offline');
    expect(health.verified).toBe(false);
    expect(JSON.stringify(health)).not.toContain(badKey);
  });

  it('Test 6b & 8 & 9: Classifies MODEL_UNAVAILABLE, NETWORK_ERROR, and QUOTA_EXCEEDED explicitly', async () => {
    // No compatible models -> MODEL_UNAVAILABLE
    mockMode = 'model_unavailable_empty';
    const noModelRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'AIzaValidPrefix_123456789', provider: 'gemini', baseUrl: mockGeminiUrl }),
    });
    const noModelJson = await noModelRes.json();
    expect(noModelRes.status).toBe(400);
    expect(noModelJson.providerStatus).toBe('MODEL_UNAVAILABLE');

    // Quota exceeded -> QUOTA_EXCEEDED
    mockMode = 'quota_exceeded';
    const quotaRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'AIzaQuotaKey_123456789', provider: 'gemini', baseUrl: mockGeminiUrl }),
    });
    const quotaJson = await quotaRes.json();
    expect(quotaRes.status).toBe(400);
    expect(quotaJson.providerStatus).toBe('QUOTA_EXCEEDED');

    // Network error -> NETWORK_ERROR (unreachable closed port)
    const closedServer = http.createServer();
    await new Promise<void>((r) => closedServer.listen(0, '127.0.0.1', () => r()));
    const closedPort = (closedServer.address() as any).port;
    closedServer.close();

    const netRes = await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: 'AIzaNetworkTest_123456789',
        provider: 'gemini',
        baseUrl: `http://127.0.0.1:${closedPort}`,
      }),
    });
    const netJson = await netRes.json();
    expect(netRes.status).toBe(400);
    expect(netJson.providerStatus).toBe('NETWORK_ERROR');

    // Verify INFERENCE_FAILED classifier directly too
    expect(classifyGeminiError({ status: 503, message: 'Service Unavailable' }).status).toBe('INFERENCE_FAILED');
  });

  it('Test 10, 11, 12 & 13: Real mocked text & visual inference attach single-frame timestamp, telemetry DB context, latencyMs, reject mismatched runs, and preserve offline fallback on key removal', async () => {
    const validKey = 'AQ.LiveInferenceKey_99887766';
    await fetch(`${gatewayUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: validKey, provider: 'gemini', baseUrl: mockGeminiUrl }),
    });

    // Test 10: Online text inference
    const textChatRes = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Summarize database counts for Street Cam 1.',
        cameraId: camARun.cameraId,
        analysisId: camARun.analysisId,
        clipHash: camARun.clipHash,
        cameraName: camARun.cameraName,
        stream: false,
      }),
    });
    expect(textChatRes.status).toBe(200);
    const textChat = await textChatRes.json();
    expect(textChat.source).toBe('gemini');
    expect(textChat.provider).toBe('gemini');
    expect(textChat.model).toBe('gemini-3.8-flash');
    expect(textChat.visionUsed).toBe(false);
    expect(textChat.latencyMs).toBeGreaterThanOrEqual(1);
    expect(textChat.frameTimestampSec).toBeNull();

    // Test 11: Visual inference with single frame & timestamp
    const tinyPngB64 = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const visChatRes = await fetch(`${gatewayUrl}/api/ai/chat?stream=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'What vehicles are visible right now?',
        frameBase64: tinyPngB64,
        currentTime: 10.6,
        cameraId: camARun.cameraId,
        analysisId: camARun.analysisId,
        clipHash: camARun.clipHash,
        cameraName: camARun.cameraName,
        stream: true,
      }),
    });
    expect(visChatRes.status).toBe(200);
    const sseRaw = await visChatRes.text();
    expect(sseRaw).toContain('"visionUsed":true');
    expect(sseRaw).toContain('"frameTimestampSec":10.6');
    expect(sseRaw).toContain('"provider":"gemini"');
    expect(sseRaw).toContain('"model":"gemini-3.8-flash"');

    const lastGenerateReq = capturedGenerateBodies[capturedGenerateBodies.length - 1];
    const sysPromptText = JSON.stringify(lastGenerateReq?.systemInstruction || '');
    expect(sysPromptText).toContain('single still camera frame');
    expect(sysPromptText).toContain('10.6s');
    expect(sysPromptText).toContain('did NOT inspect the full video');
    expect(sysPromptText).toContain('TN55CZ5446');
    const sentParts = lastGenerateReq?.contents?.[0]?.parts || [];
    expect(sentParts.some((p: any) => p.inlineData?.mimeType === 'image/jpeg')).toBe(true);

    // Switch model dynamically via /api/ai/select-model
    const selectRes = await fetch(`${gatewayUrl}/api/ai/select-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.5-flash-lite' }),
    });
    expect(selectRes.status).toBe(200);
    const selectJson = await selectRes.json();
    expect(selectJson.model).toBe('gemini-3.5-flash-lite');
    expect(selectJson.providerStatus).toBe('CONNECTED');

    // Switch back to preferred gemini-3.8-flash for inference check
    await fetch(`${gatewayUrl}/api/ai/select-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.8-flash' }),
    });

    // Test 12: Reject mismatched cameraId / analysisId and clipHash
    const mismatchRes = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Count vehicles',
        cameraId: 'wrong-cam-id',
        analysisId: camARun.analysisId,
      }),
    });
    expect(mismatchRes.status).toBe(403);
    const mismatchJson = await mismatchRes.json();
    expect(mismatchJson.error).toBe('ANALYSIS_CAMERA_MISMATCH');

    // Runtime 429 during chat surfaces QUOTA_EXCEEDED + falls back cleanly
    mockMode = 'quota_exceeded';
    const quotaChatRes = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'How many vehicles?',
        cameraId: camARun.cameraId,
        analysisId: camARun.analysisId,
        clipHash: camARun.clipHash,
        stream: false,
      }),
    });
    expect(quotaChatRes.status).toBe(200);
    const quotaChat = await quotaChatRes.json();
    expect(quotaChat.source).toBe('fallback');
    expect(quotaChat.failureCategory).toBe('QUOTA_EXCEEDED');

    // Test 13: Key removal restores NOT_CONFIGURED and preserves offline deterministic fallback
    await fetch(`${gatewayUrl}/api/ai/remove-key`, { method: 'POST' });
    const postRemoveHealth = await (await fetch(`${gatewayUrl}/api/health`)).json();
    expect(postRemoveHealth.providerStatus).toBe('NOT_CONFIGURED');
    expect(postRemoveHealth.hasGeminiKey).toBe(false);

    const offlineRes = await fetch(`${gatewayUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Summarize detections',
        cameraId: camARun.cameraId,
        analysisId: camARun.analysisId,
        clipHash: camARun.clipHash,
        cameraName: camARun.cameraName,
        stream: false,
      }),
    });
    const offlineJson = await offlineRes.json();
    expect(offlineJson.source).toBe('fallback');
    expect(offlineJson.text).toContain('5 unique vehicles');
    expect(offlineJson.text).toContain('TN55CZ5446');
  });

  it('Emergency Fix: Enforces bounded timeouts and AbortController cancellation for stalled discovery and probes', async () => {
    expect(GEMINI_DISCOVERY_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(GEMINI_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(12_000);
    expect(GEMINI_TOTAL_VERIFY_TIMEOUT_MS).toBeLessThanOrEqual(25_000);

    // 1. Stalled model discovery times out cleanly instead of hanging indefinitely
    mockMode = 'hang_discovery';
    const discStart = Date.now();
    const disc = await discoverGeminiModels('AQ.HangDiscoveryKey_1234', mockGeminiUrl, { timeoutMs: 150 });
    expect(Date.now() - discStart).toBeLessThan(1200);
    expect(disc.errorStatus).toBe('TIMEOUT');
    expect(disc.models).toEqual([]);

    // 2. Stalled candidate #1 (gemini-3.8-flash) times out and cleanly falls back to fast candidate #2 (gemini-3.5-flash-lite)
    mockMode = 'hang_probe_38_only';
    const fallbackStart = Date.now();
    const probeFallback = await probeProvider('gemini', 'AQ.SlowModelFallbackKey_1234', undefined, mockGeminiUrl, {
      discoveryTimeoutMs: 500,
      probeTimeoutMs: 150,
      totalTimeoutMs: 1200,
    });
    expect(Date.now() - fallbackStart).toBeLessThan(1100);
    expect(probeFallback.success).toBe(true);
    expect(probeFallback.status).toBe('CONNECTED');
    expect(probeFallback.model).toBe('gemini-3.5-flash-lite');

    // 3. Stalled probes across all candidates hit bounded total timeout -> TIMEOUT
    mockMode = 'hang_all_probes';
    const timeoutStart = Date.now();
    const probeTimeout = await probeProvider('gemini', 'AQ.AllHangKey_1234', undefined, mockGeminiUrl, {
      discoveryTimeoutMs: 500,
      probeTimeoutMs: 150,
      totalTimeoutMs: 300,
    });
    expect(Date.now() - timeoutStart).toBeLessThan(1000);
    expect(probeTimeout.success).toBe(false);
    expect(probeTimeout.status).toBe('TIMEOUT');

    // 4. Client cancellation via AbortController terminates discovery cleanly
    mockMode = 'hang_discovery';
    const clientAc = new AbortController();
    setTimeout(() => clientAc.abort(new Error('User clicked Cancel')), 80);
    const cancelStart = Date.now();
    const cancelled = await discoverGeminiModels('AQ.CancelKey_1234', mockGeminiUrl, {
      timeoutMs: 5000,
      abortSignal: clientAc.signal,
    });
    expect(Date.now() - cancelStart).toBeLessThan(1000);
    expect(cancelled.errorStatus).toBe('TIMEOUT');
  });
});

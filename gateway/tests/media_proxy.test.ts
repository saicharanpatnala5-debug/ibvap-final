import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { app } from '../server';

describe('Gateway Media Proxy & Error Propagation', () => {
  let aiServer: http.Server;
  let coreServer: http.Server;
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let prevAiEnv: string | undefined;
  let prevCoreEnv: string | undefined;
  let aiMode: 'ok' | 'fail' = 'ok';
  let canceledCamIds: string[] = [];

  const sampleBytes = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef', 'utf8');

  beforeAll(async () => {
    aiServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (aiMode === 'fail' && url.pathname === '/media/upload') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Disk full during media save' }));
        return;
      }
      if (url.pathname === '/media/upload' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            clipHash: 'a1b2c3d4e5f60718',
            mediaId: 'a1b2c3d4e5f60718.mp4',
            mediaUrl: '/api/vision/media/a1b2c3d4e5f60718.mp4',
            fps: 60.0,
            durationSec: 12.0,
            sizeBytes: sampleBytes.length,
          })
        );
        return;
      }
      if (url.pathname === '/media/a1b2c3d4e5f60718.mp4') {
        const rangeHeader = req.headers.range;
        if (rangeHeader === 'bytes=0-15') {
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes 0-15/${sampleBytes.length}`,
            'Content-Length': '16',
          });
          if (req.method !== 'HEAD') {
            res.end(sampleBytes.subarray(0, 16));
          } else {
            res.end();
          }
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(sampleBytes.length),
        });
        if (req.method !== 'HEAD') {
          res.end(sampleBytes);
        } else {
          res.end();
        }
        return;
      }
      if (url.pathname.startsWith('/video/analyze/cancel/') && req.method === 'POST') {
        canceledCamIds.push(url.pathname.split('/').pop() || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    coreServer = http.createServer((req, res) => {
      if ((req.url || '').startsWith('/api/cameras/') && req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => coreServer.listen(0, '127.0.0.1', resolve));
    const aiPort = (aiServer.address() as any).port;
    const corePort = (coreServer.address() as any).port;
    prevAiEnv = process.env.AI_SERVICE_URL;
    prevCoreEnv = process.env.CORE_SERVICE_URL;
    process.env.AI_SERVICE_URL = `http://127.0.0.1:${aiPort}`;
    process.env.CORE_SERVICE_URL = `http://127.0.0.1:${corePort}`;

    await new Promise<void>((resolve) => {
      gatewayServer = app.listen(0, '127.0.0.1', resolve);
    });
    const gwPort = (gatewayServer.address() as any).port;
    gatewayUrl = `http://127.0.0.1:${gwPort}`;
  });

  afterAll(async () => {
    if (prevAiEnv === undefined) delete process.env.AI_SERVICE_URL;
    else process.env.AI_SERVICE_URL = prevAiEnv;
    if (prevCoreEnv === undefined) delete process.env.CORE_SERVICE_URL;
    else process.env.CORE_SERVICE_URL = prevCoreEnv;
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    await new Promise<void>((resolve) => aiServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
  });

  it('streams binary media with HTTP 206 Content-Range and Accept-Ranges intact', async () => {
    const res = await fetch(`${gatewayUrl}/api/vision/media/a1b2c3d4e5f60718.mp4`, {
      headers: { Range: 'bytes=0-15' },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-range')).toBe(`bytes 0-15/${sampleBytes.length}`);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.equals(sampleBytes.subarray(0, 16))).toBe(true);
  });

  it('returns non-2xx error (not 200 offline fallback) when media upload fails', async () => {
    aiMode = 'fail';
    const form = new FormData();
    form.append('file', new Blob([sampleBytes], { type: 'video/mp4' }), 'sample.mp4');
    const res = await fetch(`${gatewayUrl}/api/vision/media/upload`, {
      method: 'POST',
      body: form,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBeGreaterThanOrEqual(500);
    aiMode = 'ok';
  });

  it('notifies AI service cancel endpoint when deleting a camera', async () => {
    canceledCamIds = [];
    const res = await fetch(`${gatewayUrl}/api/cameras/cam-del-99`, { method: 'DELETE' });
    expect([200, 204]).toContain(res.status);
    await new Promise((r) => setTimeout(r, 50));
    expect(canceledCamIds).toContain('cam-del-99');
  });
});

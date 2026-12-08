import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import net from 'net';
import { app, attachGatewayWebSocketProxy } from '../server';

describe('Stage 3 — Gateway Streaming, WebSocket Upgrade Proxy, SSE & SSRF Guards', () => {
  let aiServer: http.Server;
  let coreServer: http.Server;
  let gatewayServer: http.Server;
  let gatewayPort = 0;
  let gatewayUrl = '';
  let prevAi: string | undefined;
  let prevCore: string | undefined;
  const openSockets = new Set<net.Socket>();

  beforeAll(async () => {
    aiServer = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/streams/validate') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'unreachable',
              errorCode: 'UNREACHABLE',
              valid: false,
              reachable: false,
              message: `Failed connecting to ${parsed.url}`,
            })
          );
        });
        return;
      }
      if (u.pathname === '/stream/cam-live-1') {
        res.writeHead(200, {
          'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
          'Cache-Control': 'no-cache',
        });
        res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\nJPEGCHUNK1\r\n');
        setTimeout(() => {
          if (!res.writableEnded) {
            res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\nJPEGCHUNK2\r\n');
            res.end();
          }
        }, 40);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // Support native WebSocket echo on aiServer
    aiServer.on('upgrade', (req, socket) => {
      openSockets.add(socket as net.Socket);
      socket.on('close', () => openSockets.delete(socket as net.Socket));
      if (!req.url?.startsWith('/ws/')) {
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(String(key || '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.on('data', (buf) => {
        socket.write(buf);
      });
    });

    coreServer = http.createServer((req, res) => {
      if (req.url === '/api/alerts/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: {"event":"PING"}\n\n');
        setTimeout(() => res.end(), 40);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });

    await new Promise<void>((r) => aiServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => coreServer.listen(0, '127.0.0.1', () => r()));

    const aAddr = aiServer.address() as any;
    const cAddr = coreServer.address() as any;
    prevAi = process.env.AI_SERVICE_URL;
    prevCore = process.env.CORE_SERVICE_URL;
    process.env.AI_SERVICE_URL = `http://127.0.0.1:${aAddr.port}`;
    process.env.CORE_SERVICE_URL = `http://127.0.0.1:${cAddr.port}`;

    gatewayServer = http.createServer(app);
    attachGatewayWebSocketProxy(gatewayServer);
    gatewayServer.on('upgrade', (_req, socket) => {
      openSockets.add(socket as net.Socket);
      socket.on('close', () => openSockets.delete(socket as net.Socket));
    });
    await new Promise<void>((r) => gatewayServer.listen(0, '127.0.0.1', () => r()));
    const gAddr = gatewayServer.address() as any;
    gatewayPort = gAddr.port;
    gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
  });

  afterAll(async () => {
    if (prevAi !== undefined) process.env.AI_SERVICE_URL = prevAi;
    else delete process.env.AI_SERVICE_URL;
    if (prevCore !== undefined) process.env.CORE_SERVICE_URL = prevCore;
    else delete process.env.CORE_SERVICE_URL;

    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    gatewayServer.closeAllConnections?.();
    aiServer.closeAllConnections?.();
    coreServer.closeAllConnections?.();

    await Promise.all([
      new Promise<void>((r) => gatewayServer.close(() => r())),
      new Promise<void>((r) => aiServer.close(() => r())),
      new Promise<void>((r) => coreServer.close(() => r())),
    ]);
  });

  it('blocks cloud metadata SSRF and redacts embedded RTSP passwords in /api/streams/validate', async () => {
    const ssrfRes = await fetch(`${gatewayUrl}/api/streams/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data' }),
    });
    expect(ssrfRes.status).toBe(400);

    const maskedRes = await fetch(`${gatewayUrl}/api/streams/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'rtsp://admin:TopSecretPass99@192.168.1.44:554/stream1' }),
    });
    const body = await maskedRes.json();
    expect(body.valid).toBe(false);
    expect(body.message).not.toContain('TopSecretPass99');
    expect(body.message).toContain('***:***');
  });

  it('streams MJPEG chunks from /api/vision/stream/:id and SSE from /api/alerts/stream without buffering timeout', async () => {
    const mjpegRes = await fetch(`${gatewayUrl}/api/vision/stream/cam-live-1`);
    expect(mjpegRes.status).toBe(200);
    expect(mjpegRes.headers.get('content-type')).toContain('multipart/x-mixed-replace');
    const text = await mjpegRes.text();
    expect(text).toContain('JPEGCHUNK1');
    expect(text).toContain('JPEGCHUNK2');

    const sseRes = await fetch(`${gatewayUrl}/api/alerts/stream`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    expect(sseText).toContain('{"event":"PING"}');
  });

  it('proxies WebSocket upgrade requests on /api/vision/ws/:sourceId to ai-service', async () => {
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(gatewayPort, '127.0.0.1', () => {
        const wsKey = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /api/vision/ws/cam-live-1 HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${gatewayPort}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${wsKey}\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let acc = '';
      sock.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        if (acc.includes('HTTP/1.1 101 Switching Protocols')) {
          sock.destroy();
          resolve();
        }
      });
      sock.on('error', reject);
      setTimeout(() => {
        sock.destroy();
        reject(new Error('WebSocket upgrade timed out'));
      }, 3000);
    });
  });
});

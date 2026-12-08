import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { app } from '../server';

describe('Stage 2 — Gateway Truthful Health & Database Propagation', () => {
  let coreServer: http.Server;
  let aiServer: http.Server;
  let awirosServer: http.Server;
  let gatewayServer: http.Server;
  let gatewayUrl = '';
  let coreMode: 'ok' | 'db_down' | 'dead' = 'ok';
  let aiMode: 'ok' | 'dead' = 'ok';

  let prevCore: string | undefined;
  let prevAi: string | undefined;
  let prevAwiros: string | undefined;

  beforeAll(async () => {
    coreServer = http.createServer((req, res) => {
      if (coreMode === 'dead') {
        req.socket.destroy();
        return;
      }
      if (coreMode === 'db_down') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'degraded',
            service: 'core-service',
            services: {
              'core-service': 'DEGRADED',
              database: {
                status: 'DOWN',
                engine: 'PostgreSQL',
                url: 'jdbc:postgresql://localhost:5432/ibvap_test',
                error: 'Connection refused',
              },
            },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'core-service',
          services: {
            'core-service': 'UP',
            database: {
              status: 'UP',
              engine: 'PostgreSQL',
              url: 'jdbc:postgresql://localhost:5432/ibvap_test',
            },
          },
        })
      );
    });

    aiServer = http.createServer((req, res) => {
      if (aiMode === 'dead') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'ai-service' }));
    });

    awirosServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'awiros-anpr-ocr' }));
    });

    await new Promise<void>((r) => coreServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => aiServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => awirosServer.listen(0, '127.0.0.1', () => r()));

    const cAddr = coreServer.address() as any;
    const aAddr = aiServer.address() as any;
    const wAddr = awirosServer.address() as any;

    prevCore = process.env.CORE_SERVICE_URL;
    prevAi = process.env.AI_SERVICE_URL;
    prevAwiros = process.env.AWIROS_SERVICE_URL;

    process.env.CORE_SERVICE_URL = `http://127.0.0.1:${cAddr.port}`;
    process.env.AI_SERVICE_URL = `http://127.0.0.1:${aAddr.port}`;
    process.env.AWIROS_SERVICE_URL = `http://127.0.0.1:${wAddr.port}`;

    gatewayServer = http.createServer(app);
    await new Promise<void>((r) => gatewayServer.listen(0, '127.0.0.1', () => r()));
    const gAddr = gatewayServer.address() as any;
    gatewayUrl = `http://127.0.0.1:${gAddr.port}`;
  });

  afterAll(async () => {
    if (prevCore !== undefined) process.env.CORE_SERVICE_URL = prevCore;
    else delete process.env.CORE_SERVICE_URL;
    if (prevAi !== undefined) process.env.AI_SERVICE_URL = prevAi;
    else delete process.env.AI_SERVICE_URL;
    if (prevAwiros !== undefined) process.env.AWIROS_SERVICE_URL = prevAwiros;
    else delete process.env.AWIROS_SERVICE_URL;

    await Promise.all([
      new Promise<void>((r) => gatewayServer.close(() => r())),
      new Promise<void>((r) => coreServer.close(() => r())),
      new Promise<void>((r) => aiServer.close(() => r())),
      new Promise<void>((r) => awirosServer.close(() => r())),
    ]);
  });

  it('reports ONLINE only when Core, PostgreSQL, and AI-Service are UP', async () => {
    coreMode = 'ok';
    aiMode = 'ok';
    const res = await fetch(`${gatewayUrl}/api/health?refresh=1`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data.infraStatus).toBe('ONLINE');
    expect(data.services.database.status).toBe('UP');
    expect(data.services.database.engine).toBe('PostgreSQL');
  });

  it('propagates 503 database DOWN cleanly without hiding outage', async () => {
    coreMode = 'db_down';
    aiMode = 'ok';
    const res = await fetch(`${gatewayUrl}/api/health?refresh=1`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('degraded');
    expect(data.infraStatus).toBe('DEGRADED');
    expect(data.services.database.status).toBe('DOWN');
    expect(data.services.database.error).toContain('Connection refused');
  });

  it('never fabricates PostgreSQL UP or recycles stale healthy cache when Core dies', async () => {
    coreMode = 'dead';
    aiMode = 'dead';
    const res = await fetch(`${gatewayUrl}/api/health?refresh=1`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('degraded');
    expect(data.infraStatus).toBe('OFFLINE');
    expect(data.services.database.status).toBe('OFFLINE');
    expect(data.services.database.engine).toBe('UNAVAILABLE');
    expect(data.services.coreService.status).toBe('offline');
    expect(data.services.aiService.status).toBe('offline');
  });
});

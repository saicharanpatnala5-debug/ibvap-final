import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { app } from '../server';

describe('Task 8.2: Stream Validation Integrity', () => {
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let prevAiEnv: string | undefined;

  beforeAll(async () => {
    prevAiEnv = process.env.AI_SERVICE_URL;
    process.env.AI_SERVICE_URL = 'http://127.0.0.1:18998'; // Offline AI-Service port
    gatewayServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = gatewayServer.address() as { port: number };
    gatewayUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (prevAiEnv !== undefined) process.env.AI_SERVICE_URL = prevAiEnv;
    else delete process.env.AI_SERVICE_URL;
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  });

  it('does not mark an unreachable RTSP stream valid when AI-Service stream validator is unreachable', async () => {
    const res = await fetch(`${gatewayUrl}/api/streams/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'rtsp://127.0.0.1:18599/live/checkpoint' }),
    });
    const body = await res.json();
    expect(body.valid).toBe(false);
    expect(body.reachable).toBe(false);
  }, 15000);
});

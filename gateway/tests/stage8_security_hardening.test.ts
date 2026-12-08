import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import { app } from '../server';

function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('Stage 8 — Gateway Security Hardening', () => {
  let srv: http.Server | null = null;
  const origToken = process.env.API_ACCESS_TOKEN;

  afterEach(async () => {
    if (origToken === undefined) {
      delete process.env.API_ACCESS_TOKEN;
    } else {
      process.env.API_ACCESS_TOKEN = origToken;
    }
    if (srv) {
      await new Promise<void>((resolve) => srv!.close(() => resolve()));
      srv = null;
    }
  });

  it('blocks malformed Origin headers cleanly with 403 instead of crashing with 500', async () => {
    const started = await startTestServer();
    srv = started.server;

    const resp = await fetch(`${started.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'not-a-valid-origin-url',
      },
      body: JSON.stringify({ message: 'status' }),
    });
    expect(resp.status).toBe(403);
    const body = await resp.json();
    expect(body.reason).toBe('malformed origin');
  });

  it('blocks cross-site Sec-Fetch-Site and enforces API_ACCESS_TOKEN for missing-Origin callers when configured', async () => {
    process.env.API_ACCESS_TOKEN = 'test-stage8-secret-token';
    const started = await startTestServer();
    srv = started.server;

    const crossSiteResp = await fetch(`${started.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ message: 'status' }),
    });
    expect(crossSiteResp.status).toBe(403);

    const noTokenResp = await fetch(`${started.baseUrl}/api/ai/set-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'AIzaSyFakeKey123456' }),
    });
    expect(noTokenResp.status).toBe(401);

    const withTokenResp = await fetch(`${started.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-stage8-secret-token',
      },
      body: JSON.stringify({ message: 'status' }),
    });
    expect(withTokenResp.status).toBe(200);
  });

  it('rejects cloud metadata SSRF targets in /api/streams/validate', async () => {
    const started = await startTestServer();
    srv = started.server;

    const resp = await fetch(`${started.baseUrl}/api/streams/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    expect(resp.status).toBe(400);
  });
});

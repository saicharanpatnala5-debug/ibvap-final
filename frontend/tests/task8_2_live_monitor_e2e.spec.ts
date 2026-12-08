import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const STREET_CLIP = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:13000').replace(/\/$/, '');

test.describe.serial('Task 8.2: Clean Live Monitor Hydration, Fixture Isolation & Recovery (ibvap_test)', () => {
  const blobCam1 = 'cam-e2e-blob-1';
  const blobCam2 = 'cam-e2e-blob-2';
  const fxCam1 = 'cam-pg-e2e001';
  const fxCam2 = 'cam-pg-e2e002';
  const unreachableStreamCam = 'cam-e2e-rtsp-down';
  let relinkedCamId = '';
  let freshUploadedCamId = '';

  test.beforeAll(async ({ request }) => {
    const hRes = await request.get(`${BASE_URL}/api/health`);
    expect(hRes.ok()).toBe(true);
    const hJson = await hRes.json();
    const dbUrl = String(hJson?.database?.url || hJson?.services?.database?.url || '');
    expect(dbUrl).toContain('ibvap_test');
    expect(dbUrl).not.toMatch(/\/ibvap(?:\?|$)/i);
  });

  test('1. Quarantines expired blob uploads & test fixtures out of Active Video Feeds with 0 live /detect calls', async ({
    page,
    request,
  }) => {
    // Seed 2 legacy blob Camera 1 records, 2 Checkpoint Alpha cam-pg-* fixtures, and 1 unreachable RTSP stream
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: blobCam1,
        name: 'Camera 1',
        location: 'WhatsApp Video 2026-09-09 at 8.42.08 PM.mp4',
        streamUrl: 'blob:http://localhost:3000/expired-0001',
        status: 'ONLINE',
        fps: 30,
      },
    });
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: blobCam2,
        name: 'Camera 1',
        location: 'WhatsApp Video 2026-09-09 at 8.42.08 PM.mp4',
        streamUrl: 'blob:http://localhost:3000/expired-0002',
        status: 'ONLINE',
        fps: 30,
      },
    });
    await request.post(`${BASE_URL}/api/vehicles`, {
      data: {
        plateNumber: 'TN55CZ5446',
        confidence: 0.99,
        cameraId: blobCam1,
        cameraName: 'Camera 1',
        vehicleType: 'car',
        trackId: 1,
      },
    });
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: fxCam1,
        name: 'Checkpoint Alpha',
        location: 'North Gate',
        streamUrl: 'rtsp://localhost:8554/live/checkpoint',
        status: 'ONLINE',
        fps: 30,
      },
    });
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: fxCam2,
        name: 'Checkpoint Alpha',
        location: 'North Gate',
        streamUrl: 'rtsp://localhost:8554/live/checkpoint',
        status: 'ONLINE',
        fps: 30,
      },
    });
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: unreachableStreamCam,
        name: 'South Gate RTSP',
        location: 'South Gate',
        streamUrl: 'rtsp://127.0.0.1:18599/offline-gate',
        status: 'ONLINE',
        fps: 25,
      },
    });

    const detectCalls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/vision/detect')) detectCalls.push(req.url());
    });

    await page.goto(BASE_URL);
    await expect(page.locator('#metric-active-feeds')).toHaveText('0', { timeout: 15000 });
    await expect(page.locator('#metric-unavailable-feeds')).toHaveText('3', { timeout: 10000 });
    await expect(page.locator('#metric-archived-fixtures')).toHaveText('2', { timeout: 10000 });

    // No broken black <video> cards or detection engine init inside Active Video Feeds
    await expect(page.locator('#active-feeds-grid [id^="camera-feed-card-"]')).toHaveCount(0);
    await expect(page.getByText('Initializing AI Detection Engine...')).toHaveCount(0);

    // Wait 2.5s and verify 0 inference loops triggered on invalid cameras
    await page.waitForTimeout(2500);
    expect(detectCalls).toHaveLength(0);

    // Unreachable RTSP feed shows connection failure inside Unavailable Feeds
    const rtspCard = page.locator(`#camera-feed-card-${unreachableStreamCam}`);
    await expect(rtspCard).toBeVisible();
    await expect(rtspCard).toContainText('Stream Unavailable');

    // Remove South Gate RTSP from active workspace while keeping DB record intact
    await page.locator(`#archive-feed-btn-${unreachableStreamCam}`).click();
    await expect(page.locator('#metric-unavailable-feeds')).toHaveText('2', { timeout: 10000 });
    await expect(page.locator('#metric-archived-fixtures')).toHaveText('3', { timeout: 10000 });
    const camStillInDb = await request.get(`${BASE_URL}/api/cameras/${unreachableStreamCam}`);
    expect(camStillInDb.ok()).toBe(true);
    const camJson = await camStillInDb.json();
    expect(camJson.archived).toBe(true);
  });

  test('2. Re-linking expired video & uploading street clip both render durable playable READY feeds that survive reload', async ({
    page,
    request,
  }) => {
    test.setTimeout(120000);
    expect(fs.existsSync(STREET_CLIP)).toBe(true);

    await page.goto(BASE_URL);
    await expect(page.locator(`#camera-feed-card-${blobCam1}`)).toBeVisible({ timeout: 15000 });

    // Re-upload/relink expired Camera 1
    await page.locator(`#relink-file-input-${blobCam1}`).setInputFiles(STREET_CLIP);
    relinkedCamId = blobCam1;

    // Wait for promotion into Active Video Feeds (count 1)
    await expect(page.locator('#metric-active-feeds')).toHaveText('1', { timeout: 25000 });
    const relinkedCard = page.locator(`#active-feeds-grid #camera-feed-card-${blobCam1}`);
    await expect(relinkedCard).toBeVisible({ timeout: 15000 });

    const relinkedVideo = relinkedCard.locator('video');
    await expect
      .poll(
        async () =>
          relinkedVideo.evaluate((v: HTMLVideoElement) => ({
            ready: v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 15,
            src: v.currentSrc || v.src,
          })),
        { timeout: 15000 }
      )
      .toMatchObject({ ready: true });

    // Also upload a new street clip cleanly
    const beforeCams = await (await request.get(`${BASE_URL}/api/cameras`)).json();
    const beforeIds = new Set(beforeCams.map((c: any) => c.id));
    await page.locator('#main-add-camera-btn, #empty-add-camera-btn, #grid-add-camera-btn').first().click();
    await page.locator('#tab-upload-btn').click();
    await page.locator('#camera-file-input').setInputFiles(STREET_CLIP);
    await page.locator('#submit-add-camera-btn').click();
    await expect(page.locator('#add-camera-card')).toHaveCount(0, { timeout: 20000 });

    await expect
      .poll(
        async () => {
          const after = await (await request.get(`${BASE_URL}/api/cameras`)).json();
          const added = after.find((c: any) => !beforeIds.has(c.id));
          if (added) freshUploadedCamId = added.id;
          return Boolean(freshUploadedCamId);
        },
        { timeout: 10000 }
      )
      .toBe(true);

    await expect(page.locator('#metric-active-feeds')).toHaveText('2', { timeout: 15000 });
    await page.reload();
    await expect(page.locator('#metric-active-feeds')).toHaveText('2', { timeout: 15000 });
    await expect(page.locator(`#active-feeds-grid #camera-feed-card-${relinkedCamId}`)).toBeVisible();
    await expect(page.locator(`#active-feeds-grid #camera-feed-card-${freshUploadedCamId}`)).toBeVisible();

    // Historical vehicle plate on relinkedCamId remained preserved
    const vehRes = await request.get(`${BASE_URL}/api/vehicles?cameraId=${relinkedCamId}`);
    const vehList = await vehRes.json();
    expect(vehList.some((v: any) => v.plateNumber === 'TN55CZ5446')).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    for (const id of [blobCam1, blobCam2, fxCam1, fxCam2, unreachableStreamCam, freshUploadedCamId]) {
      if (id) {
        try { await request.delete(`${BASE_URL}/api/cameras/${id}`); } catch {}
      }
    }
  });
});

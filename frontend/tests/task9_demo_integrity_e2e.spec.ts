import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const STREET_CLIP = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:13000').replace(/\/$/, '');

test.describe.serial('Task 9: Demo Stabilization & ANPR Display Integrity (ibvap_test)', () => {
  let uploadedCamId = '';
  const fixtureCamId = 'cam-pg-e2e999';

  test.beforeAll(async ({ request }) => {
    const hRes = await request.get(`${BASE_URL}/api/health`);
    expect(hRes.ok()).toBe(true);
    const hJson = await hRes.json();
    const dbUrl = String(hJson?.database?.url || hJson?.services?.database?.url || '');
    expect(dbUrl).toContain('ibvap_test');
    expect(dbUrl).not.toMatch(/\/ibvap(?:\?|$)/i);
  });

  test('1. Live Monitor playback, overlay sync & no placeholder/truncated plates or cross-vehicle leaks', async ({
    page,
    request,
  }) => {
    test.setTimeout(960000);
    expect(fs.existsSync(STREET_CLIP)).toBe(true);

    const beforeCams = await (await request.get(`${BASE_URL}/api/cameras`)).json();
    const beforeIds = new Set(beforeCams.map((c: any) => c.id));

    await page.goto(BASE_URL);
    await page.waitForLoadState('networkidle');

    const addBtn = page.locator('#main-add-camera-btn, #empty-add-camera-btn, #grid-add-camera-btn').first();
    await expect(addBtn).toBeVisible({ timeout: 15000 });
    await addBtn.click();
    await page.locator('#tab-upload-btn').click();
    await page.locator('#camera-file-input').setInputFiles(STREET_CLIP);
    await page.locator('#submit-add-camera-btn').click();
    await expect(page.locator('#add-camera-card')).toHaveCount(0, { timeout: 25000 });

    await expect
      .poll(
        async () => {
          const after = await (await request.get(`${BASE_URL}/api/cameras`)).json();
          const added = after.find((c: any) => !beforeIds.has(c.id));
          if (added) uploadedCamId = added.id;
          return Boolean(uploadedCamId);
        },
        { timeout: 15000 }
      )
      .toBe(true);

    const feedCard = page.locator(`#active-feeds-grid #camera-feed-card-${uploadedCamId}`);
    await expect(feedCard).toBeVisible({ timeout: 20000 });

    const video = feedCard.locator('video').first();
    await expect
      .poll(
        async () =>
          video.evaluate((v: HTMLVideoElement) => v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 15),
        { timeout: 20000 }
      )
      .toBe(true);

    // Wait for background analysis run to complete in Core Service AND hydrate in frontend
    await expect
      .poll(
        async () => {
          const runRes = await request.get(`${BASE_URL}/api/analyses/by-camera/${encodeURIComponent(uploadedCamId)}`);
          if (!runRes.ok()) return 'MISSING';
          const runs = await runRes.json();
          const latest = Array.isArray(runs) ? runs[0] : runs;
          return String(latest?.status || 'PENDING').toUpperCase();
        },
        { timeout: 900000, intervals: [3000] }
      )
      .toBe('COMPLETED');
    await expect(feedCard).toContainText('FPS Ready', { timeout: 25000 });

    // Verify Play -> Pause controls advance currentTime
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 0.5;
      return v.play();
    });
    await page.waitForTimeout(1200);
    const playedState = await video.evaluate((v: HTMLVideoElement) => ({ paused: v.paused, t: v.currentTime }));
    expect(playedState.t).toBeGreaterThan(0.5);
    await video.evaluate((v: HTMLVideoElement) => v.pause());

    const checkTimestamps = [0.6, 4.2, 7.6, 10.6, 13.0, 14.8, 16.2];
    for (const ts of checkTimestamps) {
      await video.evaluate((v: HTMLVideoElement, target: number) => {
        v.pause();
        v.currentTime = target;
        v.dispatchEvent(new Event('seeked'));
      }, ts);
      await page.waitForTimeout(400);

      const cardText = await feedCard.innerText();
      // Placeholders and unvalidated fragments must never render as recognized plates
      expect(cardText).not.toContain('UNREADBE');
      expect(cardText).not.toContain('UNRADEBE');
      expect(cardText).not.toContain('NREAULE');
      expect(cardText).not.toContain('UNBE');
      expect(cardText).not.toMatch(/\bKA01MV\b(?!66)/);

      if (ts === 0.6) {
        await expect
          .poll(async () => (await feedCard.innerText()).includes('TN55CZ5446'), { timeout: 5000 })
          .toBe(true);
      }
      if (ts === 4.2) {
        await expect
          .poll(async () => (await feedCard.innerText()).includes('KA01MW4498'), { timeout: 5000 })
          .toBe(true);
      }
      if (ts === 7.6) {
        await expect
          .poll(async () => (await feedCard.innerText()).includes('HR51AZ3919'), { timeout: 5000 })
          .toBe(true);
      }
      if (ts === 10.6) {
        expect(cardText).not.toContain('TN55C54');
      }
      if (ts === 14.8 || ts === 16.2) {
        // Track #1 must never leak TN55CZ5446 onto receding dark SUV / late scene
        expect(cardText).not.toContain('TN55CZ5446');
      }
    }
  });

  test('2. Vehicle Registry shows honest VAHAN wording, excludes fixtures/placeholders, keeps 3 target plates & crops', async ({
    page,
    request,
  }) => {
    test.setTimeout(60000);
    // Seed an integration test fixture camera & plate (HR26DK8337) to ensure workspace isolation
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: fixtureCamId,
        name: 'INTEGRATION_TEST',
        location: 'Fixture Harness',
        streamUrl: 'rtsp://localhost:8554/live/fixture',
        status: 'OFFLINE',
        fps: 30,
      },
    });
    await request.post(`${BASE_URL}/api/vehicles`, {
      data: {
        plateNumber: 'HR26DK8337',
        confidence: 0.99,
        cameraId: fixtureCamId,
        cameraName: 'INTEGRATION_TEST',
        vehicleType: 'car',
        trackId: 1,
      },
    });

    await page.goto(BASE_URL);
    await page.waitForLoadState('networkidle');
    await expect(page.locator(`#camera-feed-card-${uploadedCamId}`)).toContainText('FPS Ready', { timeout: 25000 });
    await page.waitForTimeout(500);

    await page.locator('#nav-anpr-tab').click();
    await expect(page.locator('#anpr-registry-view')).toBeVisible({ timeout: 10000 });

    const vahanPill = page.locator('#vahan-connection-status-pill');
    await expect(vahanPill).toBeVisible();
    await expect(vahanPill).toContainText('External VAHAN Offline');
    await expect(page.locator('#anpr-registry-view')).not.toContainText('Simulated Registry Integration');
    await expect(page.locator('#anpr-registry-view')).toContainText('VAHAN');

    const registryText = await page.locator('#anpr-registry-view').innerText();
    expect(registryText).not.toContain('HR26DK8337');
    expect(registryText).not.toContain('UNREADBE');
    expect(registryText).not.toContain('UNRADEBE');
    expect(registryText).not.toContain('NREAULE');
    expect(registryText).not.toMatch(/\bKA01MV\b(?!66)/);

    for (const targetPlate of ['TN55CZ5446', 'KA01MW4498', 'HR51AZ3919']) {
      const card = page.locator(`#plate-item-${targetPlate}`);
      await expect(card).toBeVisible({ timeout: 10000 });
      await expect(card).toContainText('Confirmed');
      await expect(card.locator('img').first()).toBeVisible();
    }
  });

  test('3. Grounded Copilot reports 34 vehicles, 4 pedestrians, valid plates, and excludes placeholder noise', async ({
    page,
  }) => {
    test.setTimeout(60000);
    await page.goto(BASE_URL);
    await page.waitForLoadState('networkidle');
    await expect(page.locator(`#camera-feed-card-${uploadedCamId}`)).toContainText('FPS Ready', { timeout: 25000 });
    await page.locator('#nav-command-tab').click();

    const welcomeBubble = page.locator('[data-testid="chat-bubble-ai"]').first();
    await expect(welcomeBubble).toBeVisible({ timeout: 10000 });
    await expect(welcomeBubble).toContainText('ready');

    const input = page.locator('#ai-command-input, input[placeholder*="Ask your data"]').first();
    const submitBtn = page.locator('#ai-command-submit-btn, button[type="submit"]').first();

    await input.fill('Summarize exact vehicle count, pedestrian count, and recognized plates on this clip');
    await submitBtn.click();

    const latestBubble = page.locator('[data-testid="chat-bubble-ai"]').last();
    await expect
      .poll(
        async () => {
          const text = await latestBubble.innerText();
          return text.includes('34') && text.includes('4') && text.includes('TN55CZ5446');
        },
        { timeout: 20000, intervals: [500] }
      )
      .toBe(true);

    const reply = await latestBubble.innerText();
    expect(reply).toContain('34');
    expect(reply).toContain('4');
    expect(reply).toContain('TN55CZ5446');
    expect(reply).toContain('KA01MW4498');
    expect(reply).toContain('HR51AZ3919');
    expect(reply).not.toContain('UNREADBE');
    expect(reply).not.toContain('UNRADEBE');
    expect(reply).not.toContain('NREAULE');
    expect(reply).not.toMatch(/\bKA01MV\b(?!66)/);
  });

  test.afterAll(async ({ request }) => {
    for (const id of [uploadedCamId, fixtureCamId]) {
      if (id) {
        try {
          await request.delete(`${BASE_URL}/api/cameras/${id}`);
        } catch {}
      }
    }
  });
});

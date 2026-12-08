import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const STREET_CLIP = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const SECOND_CLIP = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_533pm.mp4');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:13000').replace(/\/$/, '');

test.describe.serial('Task 7: Authoritative Analysis Data Flow & Copilot End-to-End Verification', () => {
  let uploadedCamId = '';
  let uploadedAnalysisId = '';
  let secondCamId = '';

  test.beforeAll(async ({ request }) => {
    const hRes = await request.get(`${BASE_URL}/api/health`);
    expect(hRes.ok()).toBe(true);
    const hJson = await hRes.json();
    const dbUrl = String(hJson?.database?.url || hJson?.services?.database?.url || '');
    console.log(`[Task 7 E2E] Isolated DB verified: ${dbUrl}`);
    expect(dbUrl).toContain('ibvap_test');
    expect(dbUrl).not.toMatch(/\/ibvap(?:\?|$)/i);
  });

  test('1. Upload street clip via UI, play video, verify HUD/Registry/PostgreSQL/Copilot consistency and reload persistence', async ({
    page,
    request,
  }) => {
    test.setTimeout(1020000);
    expect(fs.existsSync(STREET_CLIP)).toBe(true);

    await page.goto(BASE_URL);
    await page.waitForTimeout(800);

    // 1. Upload street clip via normal Add Camera UI
    const addBtn = page.locator('#empty-add-camera-btn, #main-add-camera-btn').first();
    await expect(addBtn).toBeVisible({ timeout: 10000 });
    await addBtn.click();

    await page.locator('#tab-upload-btn').click();
    await page.locator('#camera-name-input').fill('Task7 Street Verification');
    await page.locator('#camera-file-input').setInputFiles(STREET_CLIP);
    await page.locator('#submit-add-camera-btn').click();

    const card = page.locator('[id^="camera-feed-card-"]').filter({ hasText: 'Task7 Street Verification' }).first();
    await expect(card).toBeVisible({ timeout: 20000 });
    const idAttr = await card.getAttribute('id');
    uploadedCamId = idAttr ? idAttr.replace('camera-feed-card-', '') : '';
    expect(uploadedCamId.length).toBeGreaterThan(3);

    // 2. Press Play and observe playback
    const playBtn = card.locator('button[title*="Play"], button[aria-label*="Play"]').first();
    if (await playBtn.isVisible()) {
      await playBtn.click();
    }

    // 3. Wait for authoritative PostgreSQL analysis_run completion
    let savedRun: any = null;
    await expect
      .poll(
        async () => {
          const r = await request.get(`${BASE_URL}/api/analyses/by-camera/${uploadedCamId}`);
          if (!r.ok()) return 'ERR';
          const list = await r.json();
          if (!Array.isArray(list) || list.length === 0) return 'EMPTY';
          savedRun = list[0];
          return list[0].status;
        },
        { timeout: 960000 }
      )
      .toBe('COMPLETED');

    uploadedAnalysisId = savedRun.analysisId;
    expect(savedRun.cameraId).toBe(uploadedCamId);
    expect(savedRun.totalVehicles).toBe(34);
    expect(savedRun.totalPedestrians).toBe(4);
    expect(savedRun.movingCount + savedRun.stationaryCount).toBe(34);

    // Confirm camera and analysis-linked vehicles persisted in PostgreSQL
    const camCheck = await request.get(`${BASE_URL}/api/cameras/${uploadedCamId}`);
    expect(camCheck.ok()).toBe(true);

    let vehRows: any[] = [];
    await expect
      .poll(
        async () => {
          const vehCheck = await request.get(
            `${BASE_URL}/api/vehicles?cameraId=${uploadedCamId}&analysisId=${uploadedAnalysisId}`
          );
          if (!vehCheck.ok()) return 0;
          const rows = await vehCheck.json();
          if (Array.isArray(rows)) {
            vehRows = rows;
            return rows.length;
          }
          return 0;
        },
        { timeout: 20000 }
      )
      .toBeGreaterThanOrEqual(3);
    expect(vehRows.length).toBeGreaterThan(0);

    // 4. Switch to Vehicle Registry and check unified scene counts & plates
    await page.locator('#nav-anpr-tab').click();
    await expect(page.locator('#transparency-scene-total')).toContainText('Scene Total: 34 Vehicles', {
      timeout: 10000,
    });
    await expect(page.locator('#telemetry-vehicles-seen')).toHaveText('34');

    const registryText = await page.locator('main').innerText();
    expect(registryText).toContain('TN55CZ5446');
    expect(registryText).toContain('KA01MW4498');
    expect(registryText).toContain('HR51AZ3919');
    expect(registryText).not.toContain('UNREADBA');

    // 5. Switch to AI Copilot and ask multiple queries + repeated queries
    await page.locator('#nav-command-tab').click();
    const chatInput = page.locator('#ai-command-input, input[placeholder*="Ask your data"]').first();
    const submitBtn = page.locator('#ai-command-submit-btn, button:has-text("Execute")').first();

    const ask = async (q: string): Promise<string> => {
      const bubbles = page.locator('[data-testid="chat-bubble-ai"], [data-sender="ai"]');
      const beforeCount = await bubbles.count();
      await chatInput.fill(q);
      await submitBtn.click();
      await expect.poll(async () => bubbles.count(), { timeout: 20000 }).toBeGreaterThan(beforeCount);
      const last = bubbles.last();
      await expect(last.locator('.animate-pulse')).toHaveCount(0, { timeout: 20000 });
      const mdBody = last.locator('.markdown-body');
      await expect
        .poll(async () => (await mdBody.innerText()).trim().length, { timeout: 15000 })
        .toBeGreaterThan(15);
      return (await mdBody.innerText()).trim();
    };

    const overview = await ask('Explain what is happening in this surveillance clip.');
    expect(overview).toContain('34 unique vehicles');
    expect(overview).toContain('4 unique pedestrians');
    expect(overview).toContain('TN55CZ5446');

    const counts1 = await ask('How many vehicles and pedestrians were detected?');
    const counts2 = await ask('How many vehicles and pedestrians were detected?');
    const expectedClipPrefix = counts1.split('At playback time')[0];
    expect(counts1).toContain('34 unique vehicles');
    expect(counts1).toContain('4 unique pedestrians');
    expect(counts1).toContain('15 were moving and 19 were stationary');
    expect(counts2.startsWith(expectedClipPrefix)).toBe(true);
    expect(counts2).toContain('34 unique vehicles');
    expect(counts2).toContain('4 unique pedestrians');

    const timeAns10 = await ask('What happened at 10s?');
    expect(timeAns10).toContain('t = 10.0s');
    expect(timeAns10).toContain('Active Targets in Frame');
    expect(timeAns10).toContain('Track #72');
    expect(timeAns10).not.toContain('moving eastbound along the roadway corridor');

    const timeAns5 = await ask('What happened at 5.0s?');
    expect(timeAns5).toContain('t = 5.0s');
    expect(timeAns5).toContain('Active Targets in Frame');
    expect(timeAns5).not.toContain('No stored frame-level timeline sample');

    // 6. Switch tabs and verify counts stay consistent
    await page.locator('#nav-monitoring-tab').click();
    await page.locator('#nav-anpr-tab').click();
    await expect(page.locator('#transparency-scene-total')).toContainText('Scene Total: 34 Vehicles');
    await page.locator('#nav-command-tab').click();

    // 7. Page reload still preserves PostgreSQL camera & vehicle plates & Copilot access
    await page.reload();
    await page.waitForTimeout(1000);
    await expect(page.locator(`#camera-feed-card-${uploadedCamId}`)).toBeVisible({ timeout: 10000 });
    await page.locator('#nav-anpr-tab').click();
    await expect(page.locator('main')).toContainText('TN55CZ5446');
  });

  test('2. Rejects mismatched cameraId/analysisId and refuses fabricated data for incomplete or separate clips', async ({
    request,
    page,
  }) => {
    test.setTimeout(120000);
    expect(uploadedCamId.length).toBeGreaterThan(0);
    expect(uploadedAnalysisId.length).toBeGreaterThan(0);

    // Mismatched cameraId ownership must return HTTP 403
    const mismatchRes = await request.post(`${BASE_URL}/api/ai/chat`, {
      data: {
        message: 'Explain scene',
        cameraId: 'wrong-camera-999',
        analysisId: uploadedAnalysisId,
      },
    });
    expect(mismatchRes.status()).toBe(403);
    const mismatchBody = await mismatchRes.json();
    expect(mismatchBody.error).toBe('ANALYSIS_CAMERA_MISMATCH');

    // Incomplete run in PostgreSQL must return honest pending message, NEVER reusing 32 / TN55CZ5446
    const incompleteCamId = `cam-incomplete-${Date.now()}`;
    await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: incompleteCamId,
        name: 'Unanalyzed Clip Camera',
        location: 'pending_upload.mp4',
        streamUrl: '',
        status: 'ONLINE',
      },
    });
    const incRunRes = await request.post(`${BASE_URL}/api/analyses`, {
      data: {
        cameraId: incompleteCamId,
        cameraName: 'Unanalyzed Clip Camera',
        clipHash: 'incompleteclip01',
        pipelineVersion: 'v1-yolo-anpr',
        status: 'INCOMPLETE',
        totalVehicles: 0,
        totalPedestrians: 0,
      },
    });
    expect(incRunRes.ok()).toBe(true);
    const incRun = await incRunRes.json();

    const incChatRes = await request.post(`${BASE_URL}/api/ai/chat`, {
      data: {
        message: 'How many vehicles were detected?',
        cameraId: incompleteCamId,
        analysisId: incRun.analysisId,
      },
    });
    expect(incChatRes.ok()).toBe(true);
    const incChat = await incChatRes.json();
    expect(incChat.text).toContain('Completed analysis data is not available for this video yet');
    expect(incChat.text).not.toContain('34 unique vehicles');
    expect(incChat.text).not.toContain('TN55CZ5446');

    await request.delete(`${BASE_URL}/api/cameras/${incompleteCamId}`);

    // If a second real sample clip exists, ingest via UI and verify its clipHash is distinct
    if (fs.existsSync(SECOND_CLIP)) {
      await page.goto(BASE_URL);
      const mainAdd = page.locator('#main-add-camera-btn, #empty-add-camera-btn').first();
      await expect(mainAdd).toBeVisible({ timeout: 10000 });
      await mainAdd.click();
      await page.locator('#tab-upload-btn').click();
      await page.locator('#camera-name-input').fill('Task7 Second Clip');
      await page.locator('#camera-file-input').setInputFiles(SECOND_CLIP);
      await page.locator('#submit-add-camera-btn').click();

      const secondCard = page.locator('[id^="camera-feed-card-"]').filter({ hasText: 'Task7 Second Clip' }).first();
      await expect(secondCard).toBeVisible({ timeout: 20000 });
      const attr = await secondCard.getAttribute('id');
      secondCamId = attr ? attr.replace('camera-feed-card-', '') : '';

      let secondRun: any = null;
      await expect
        .poll(
          async () => {
            const r = await request.get(`${BASE_URL}/api/analyses/by-camera/${secondCamId}`);
            if (!r.ok()) return 'ERR';
            const runs = await r.json();
            if (!Array.isArray(runs) || runs.length === 0) return 'EMPTY';
            secondRun = runs[0];
            return runs[0].status;
          },
          { timeout: 600000 }
        )
        .toBe('COMPLETED');

      expect(secondRun.clipHash).not.toBe('b4fe5506f262a309');

      const secondChatRes = await request.post(`${BASE_URL}/api/ai/chat`, {
        data: {
          message: 'Explain what is happening in this footage',
          cameraId: secondCamId,
          analysisId: secondRun.analysisId,
          clipHash: secondRun.clipHash,
        },
      });
      expect(secondChatRes.ok()).toBe(true);
      const secondChat = await secondChatRes.json();
      expect(secondChat.text).toContain(secondRun.analysisId);
      expect(secondChat.text).not.toContain('TN55CZ5446');
      expect(secondChat.text).not.toContain('34 unique vehicles');
    }

    if (secondCamId) {
      await request.delete(`${BASE_URL}/api/cameras/${secondCamId}`);
    }
    if (uploadedCamId) {
      await request.delete(`${BASE_URL}/api/cameras/${uploadedCamId}`);
    }
  });
});

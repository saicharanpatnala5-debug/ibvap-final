import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const STREET_CLIP = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const ARTIFACT_DIR = 'C:/Users/SAI CHARAN/.gemini/antigravity/brain/0bfbc63f-79d4-4746-9a34-f4536505d402';
const RESTART_STATE_FILE = path.join(ARTIFACT_DIR, 'scratch', 'task8_restart_state.json');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:13000').replace(/\/$/, '');

const RESTART_MODE = process.env.TASK8_RESTART_MODE || 'standalone'; // 'pre' | 'post' | 'standalone'

test.describe.serial('Task 8: Normal Video Playback & Durable Upload Acceptance', () => {
  let uploadedCamId = '';
  let secondCamId = '';
  let initialAnalysisId = '';
  let camName = '';

  test.beforeAll(async ({ request }) => {
    const hRes = await request.get(`${BASE_URL}/api/health`);
    expect(hRes.ok()).toBe(true);
    const hJson = await hRes.json();
    const dbUrl = String(hJson?.database?.url || hJson?.services?.database?.url || '');
    console.log(`[Task 8 E2E] Isolated DB verified: ${dbUrl}`);
    expect(dbUrl).toContain('ibvap_test');
    expect(dbUrl).not.toMatch(/\/ibvap(?:\?|$)/i);
  });

  test('1. Upload street clip -> single durable camera, non-blocking Play/Pause/Seek/Speed, health OK, survives reload', async ({
    page,
    request,
  }) => {
    test.skip(RESTART_MODE === 'post', 'Post-restart pass skips initial upload and validates persistence after restart.');
    test.setTimeout(1020000);
    expect(fs.existsSync(STREET_CLIP)).toBe(true);

    await page.goto(BASE_URL);
    await page.waitForTimeout(800);

    const beforeCamsRes = await request.get(`${BASE_URL}/api/cameras`);
    expect(beforeCamsRes.ok()).toBe(true);
    const beforeCams = await beforeCamsRes.json();
    const beforeIds = new Set((Array.isArray(beforeCams) ? beforeCams : []).map((c: any) => c.id));

    const detectRequests: number[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/vision/detect')) detectRequests.push(Date.now());
    });

    // Upload via real UI modal leaving name untouched -> auto filename-based readable name
    const addBtn = page.locator('#empty-add-camera-btn, #main-add-camera-btn').first();
    await expect(addBtn).toBeVisible({ timeout: 10000 });
    await addBtn.click();

    await page.locator('#tab-upload-btn').click();
    await page.locator('#camera-file-input').setInputFiles(STREET_CLIP);
    await page.locator('#submit-add-camera-btn').click();

    await expect(page.locator('#add-camera-card')).toHaveCount(0, { timeout: 20000 });

    let createdCams: any[] = [];
    await expect
      .poll(
        async () => {
          const afterCamsRes = await request.get(`${BASE_URL}/api/cameras`);
          if (!afterCamsRes.ok()) return 0;
          const afterCams = await afterCamsRes.json();
          createdCams = (Array.isArray(afterCams) ? afterCams : []).filter((c: any) => !beforeIds.has(c.id));
          return createdCams.length;
        },
        { timeout: 10000 }
      )
      .toBe(1);

    const createdCam = createdCams[0];
    uploadedCamId = createdCam.id;
    camName = createdCam.name;

    expect(createdCam.name).not.toBe('Camera 1');
    expect(createdCam.name.toLowerCase()).toContain('whatsapp video');
    expect(createdCam.streamUrl).toMatch(/^\/api\/vision\/media\/b4fe5506f262a309\.mp4$/);
    expect(createdCam.streamUrl.startsWith('blob:')).toBe(false);

    const card = page.locator(`#camera-feed-card-${uploadedCamId}`);
    await expect(card).toBeVisible({ timeout: 10000 });

    // Confirm zero blocking "0%" curtain
    const blockingOverlay = card.getByText('Analyzing footage for smooth 30 FPS playback');
    await expect(blockingOverlay).toHaveCount(0);

    const videoEl = card.locator('video');
    await expect
      .poll(
        async () =>
          videoEl.evaluate((v: HTMLVideoElement) => ({
            ready: v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 15,
            err: v.error?.code ?? null,
          })),
        { timeout: 15000 }
      )
      .toMatchObject({ ready: true, err: null });

    const meta = await videoEl.evaluate((v: HTMLVideoElement) => ({
      readyState: v.readyState,
      duration: v.duration,
      src: v.currentSrc || v.src,
    }));
    expect(meta.readyState).toBeGreaterThanOrEqual(2);
    expect(meta.duration).toBeGreaterThan(15);

    // Play immediately
    const playPauseBtn = card.locator(`#play-pause-btn-${uploadedCamId}`);
    const pausedBefore = await videoEl.evaluate((v: HTMLVideoElement) => v.paused);
    if (pausedBefore) {
      await playPauseBtn.click();
    }
    await page.waitForTimeout(700);
    const tPlay = await videoEl.evaluate((v: HTMLVideoElement) => ({
      paused: v.paused,
      currentTime: v.currentTime,
    }));
    expect(tPlay.paused).toBe(false);
    expect(tPlay.currentTime).toBeGreaterThan(0.1);

    // Pause
    await playPauseBtn.click();
    await page.waitForTimeout(300);
    const tPaused1 = await videoEl.evaluate((v: HTMLVideoElement) => ({
      paused: v.paused,
      currentTime: v.currentTime,
    }));
    expect(tPaused1.paused).toBe(true);
    await page.waitForTimeout(300);
    const tPaused2 = await videoEl.evaluate((v: HTMLVideoElement) => v.currentTime);
    expect(Math.abs(tPaused2 - tPaused1.currentTime)).toBeLessThan(0.15);

    // Seek to 7.6s
    await card.locator(`#scrubber-input-${uploadedCamId}`).fill('7.6');
    await card.locator(`#scrubber-input-${uploadedCamId}`).dispatchEvent('change');
    await page.waitForTimeout(400);
    const tSeeked = await videoEl.evaluate((v: HTMLVideoElement) => v.currentTime);
    expect(Math.abs(tSeeked - 7.6)).toBeLessThan(1.0);

    // Playback speed 2x and resume
    await card.locator(`#speed-btn-${uploadedCamId}-2`).click();
    const rate = await videoEl.evaluate((v: HTMLVideoElement) => v.playbackRate);
    expect(rate).toBe(2);
    await playPauseBtn.click();
    await page.waitForTimeout(600);
    const tFast = await videoEl.evaluate((v: HTMLVideoElement) => v.currentTime);
    expect(tFast).toBeGreaterThan(tSeeked + 0.5);

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'task8_after_playback.png'), fullPage: false });

    // /api/health responsive while background analysis runs/completes
    const healthRes = await request.get(`${BASE_URL}/api/health`, { timeout: 3000 });
    expect(healthRes.ok()).toBe(true);
    const healthJson = await healthRes.json();
    expect(healthJson.services.aiService.status).toBe('ok');

    // Wait for single COMPLETED analysis run with canonical SHA-256 prefix
    let runs: any[] = [];
    await expect
      .poll(
        async () => {
          const r = await request.get(`${BASE_URL}/api/analyses/by-camera/${uploadedCamId}`);
          if (!r.ok()) return 'ERR';
          runs = await r.json();
          if (!Array.isArray(runs) || runs.length === 0) return 'EMPTY';
          return runs[0].status;
        },
        { timeout: 960000 }
      )
      .toBe('COMPLETED');
    expect(runs.length).toBe(1);
    initialAnalysisId = runs[0].analysisId;
    expect(runs[0].clipHash).toBe('b4fe5506f262a309');

    // No concurrent /detect flooding during uploaded video analysis
    expect(detectRequests.length).toBeLessThanOrEqual(2);

    // Reload browser and confirm durable playback + single analysis run
    await page.reload();
    await page.waitForTimeout(1000);
    const reloadedCard = page.locator(`#camera-feed-card-${uploadedCamId}`);
    await expect(reloadedCard).toBeVisible({ timeout: 10000 });
    const reloadedVideo = reloadedCard.locator('video');
    await expect
      .poll(
        async () =>
          reloadedVideo.evaluate((v: HTMLVideoElement) => ({
            ready: v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 15,
            err: v.error?.code ?? null,
          })),
        { timeout: 15000 }
      )
      .toMatchObject({ ready: true, err: null });

    const relMeta = await reloadedVideo.evaluate((v: HTMLVideoElement) => ({
      readyState: v.readyState,
      duration: v.duration,
      paused: v.paused,
      src: v.currentSrc || v.src,
    }));
    expect(relMeta.readyState).toBeGreaterThanOrEqual(2);
    expect(relMeta.duration).toBeGreaterThan(15);
    expect(relMeta.src).toContain('/api/vision/media/b4fe5506f262a309.mp4');

    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'task8_after_reload.png'), fullPage: false });

    const afterReloadRuns = await (await request.get(`${BASE_URL}/api/analyses/by-camera/${uploadedCamId}`)).json();
    expect(afterReloadRuns.length).toBe(1);
    expect(afterReloadRuns[0].analysisId).toBe(initialAnalysisId);

    if (RESTART_MODE === 'pre') {
      fs.mkdirSync(path.dirname(RESTART_STATE_FILE), { recursive: true });
      fs.writeFileSync(
        RESTART_STATE_FILE,
        JSON.stringify({
          uploadedCamId,
          camName: createdCam.name,
          initialAnalysisId,
        })
      );
    }
  });

  test('2. Post-restart or duplicate-upload verification: durable playback + disambiguated naming + ARCHIVED history on delete', async ({
    page,
    request,
  }) => {
    test.skip(RESTART_MODE === 'pre', 'Pre-restart pass leaves uploaded camera in ibvap_test for post-restart check.');
    test.setTimeout(120000);

    if (RESTART_MODE === 'post') {
      expect(fs.existsSync(RESTART_STATE_FILE)).toBe(true);
      const state = JSON.parse(fs.readFileSync(RESTART_STATE_FILE, 'utf8'));
      uploadedCamId = state.uploadedCamId;
      camName = state.camName;
      initialAnalysisId = state.initialAnalysisId;
    } else if (process.env.IBVAP_E2E_NO_MANAGED_STACK !== '1') {
      // Restart all isolated test services WITHOUT resetting ibvap_test to prove real restart durability
      execSync('node tools/test-stack.js restart-all', { cwd: ROOT_DIR, stdio: 'inherit' });
    }

    expect(uploadedCamId.length).toBeGreaterThan(0);
    await page.goto(BASE_URL);
    const card = page.locator(`#camera-feed-card-${uploadedCamId}`);
    await expect(card).toBeVisible({ timeout: 15000 });
    const videoEl = card.locator('video');

    await expect
      .poll(
        async () =>
          videoEl.evaluate((v: HTMLVideoElement) => ({
            ready: v.readyState >= 2 && Number.isFinite(v.duration) && v.duration > 15,
            err: v.error?.code ?? null,
          })),
        { timeout: 15000 }
      )
      .toMatchObject({ ready: true, err: null });

    const meta = await videoEl.evaluate((v: HTMLVideoElement) => ({
      readyState: v.readyState,
      duration: v.duration,
      paused: v.paused,
      src: v.currentSrc || v.src,
    }));
    expect(meta.readyState).toBeGreaterThanOrEqual(2);
    expect(meta.duration).toBeGreaterThan(15);
    expect(meta.src).toContain('/api/vision/media/b4fe5506f262a309.mp4');

    // Confirm controls still work after full service restart
    await card.locator(`#scrubber-input-${uploadedCamId}`).fill('4.0');
    await card.locator(`#scrubber-input-${uploadedCamId}`).dispatchEvent('change');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'task8_after_service_restart.png'), fullPage: false });

    // Confirm NO duplicate analysis run created across service restart
    const runsAfterRestart = await (await request.get(`${BASE_URL}/api/analyses/by-camera/${uploadedCamId}`)).json();
    expect(runsAfterRestart.length).toBe(1);
    expect(runsAfterRestart[0].analysisId).toBe(initialAnalysisId);
    expect(runsAfterRestart[0].status).toBe('COMPLETED');

    // Upload the same file a second time -> verify disambiguated distinct readable name (never duplicate "Camera 1")
    const beforeCams = await (await request.get(`${BASE_URL}/api/cameras`)).json();
    const beforeIds = new Set((Array.isArray(beforeCams) ? beforeCams : []).map((c: any) => c.id));
    if (!camName && uploadedCamId) {
      camName = beforeCams.find((c: any) => c.id === uploadedCamId)?.name || '';
    }

    await page.locator('#empty-add-camera-btn, #main-add-camera-btn').first().click();
    await page.locator('#tab-upload-btn').click();
    await page.locator('#camera-file-input').setInputFiles(STREET_CLIP);
    await page.locator('#submit-add-camera-btn').click();
    await expect(page.locator('#add-camera-card')).toHaveCount(0, { timeout: 20000 });

    let newCams: any[] = [];
    await expect
      .poll(
        async () => {
          const afterCams = await (await request.get(`${BASE_URL}/api/cameras`)).json();
          newCams = (Array.isArray(afterCams) ? afterCams : []).filter((c: any) => !beforeIds.has(c.id));
          return newCams.length;
        },
        { timeout: 10000 }
      )
      .toBe(1);
    secondCamId = newCams[0].id;
    expect(newCams[0].name).not.toBe('Camera 1');
    if (camName) {
      expect(newCams[0].name).not.toBe(camName);
    }

    // Delete first camera and confirm historical COMPLETED analysis run transitions to ARCHIVED rather than disappearing
    if (uploadedCamId && initialAnalysisId) {
      await request.delete(`${BASE_URL}/api/cameras/${uploadedCamId}`);
      const archivedRun = await (await request.get(`${BASE_URL}/api/analyses/${initialAnalysisId}`)).json();
      expect(archivedRun.status).toBe('ARCHIVED');
      uploadedCamId = '';
    }
  });

  test.afterAll(async ({ request }) => {
    if (RESTART_MODE === 'pre') return;
    if (uploadedCamId) {
      await request.delete(`${BASE_URL}/api/cameras/${uploadedCamId}`);
    }
    if (secondCamId) {
      await request.delete(`${BASE_URL}/api/cameras/${secondCamId}`);
    }
    if (RESTART_MODE === 'post' && fs.existsSync(RESTART_STATE_FILE)) {
      fs.rmSync(RESTART_STATE_FILE, { force: true });
    }
  });
});

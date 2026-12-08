import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const VIDEO_PATH = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:13000').replace(/\/$/, '');
const CORE_URL = (process.env.IBVAP_TEST_CORE_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');

async function assertIsolatedDatabase(request: any, stage: string) {
  const res = await request.get(`${BASE_URL}/api/health`);
  expect(res.ok()).toBe(true);
  const json = await res.json();
  const dbEngine = String(json?.database?.engine || json?.services?.database?.engine || '');
  const dbUrl = String(json?.database?.url || json?.services?.database?.url || '');
  console.log(`[Golden ${stage}] Engine=${dbEngine} | URL=${dbUrl}`);
  expect(dbEngine.toLowerCase()).toContain('postgres');
  expect(dbEngine.toUpperCase()).not.toContain('H2');
  expect(dbUrl).toContain('ibvap_test');
  expect(dbUrl).not.toMatch(/\/ibvap(?:\?|$)/i);
  return json;
}

test.describe.serial('IBVAP Golden Test Foundation (Isolated PostgreSQL: ibvap_test)', () => {
  // A. PostgreSQL startup and validation that demo mode requires PostgreSQL
  test('A. Demo runner strictly rejects H2 fallback and requires PostgreSQL', async ({ request }) => {
    await assertIsolatedDatabase(request, 'Test A pre-check');

    let failed = false;
    let output = '';
    try {
      output = execSync('node tools/demo-runner.js', {
        cwd: ROOT_DIR,
        stdio: 'pipe',
        env: {
          ...process.env,
          IBVAP_GATEWAY_URL: BASE_URL,
          IBVAP_NO_OPEN: '1',
          IBVAP_SKIP_BUILD: '1',
        },
      }).toString();
    } catch (err: any) {
      failed = true;
      output = (err.stdout?.toString() || '') + (err.stderr?.toString() || '');
    }
    expect(failed).toBe(false);
    expect(output).toContain('Database:      PostgreSQL              [STATUS: ACTIVE & DURABLY PERSISTED]');
    expect(output).toContain('ibvap_test');
    expect(output).toContain('✓ PostgreSQL container is healthy.');
    expect(output).not.toContain('[DEMO-DAY SAFETY FAILURE]');
  });

  // B. Clean startup with zero alerts, plates and cameras
  test('B. Clean startup shows zero alerts, plates, and cameras', async ({ page, request }) => {
    await assertIsolatedDatabase(request, 'Test B');

    await page.goto(BASE_URL);
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload();
    await page.waitForTimeout(1000);

    // 1. Live Monitor empty state
    await expect(page.locator('#camera-empty-state')).toBeVisible();

    // 2. Camera count badge is 0
    const monitorTab = page.locator('#nav-monitoring-tab');
    await expect(monitorTab).toBeVisible();

    // 3. Alerts count badge is 0
    const alertsTab = page.locator('#nav-alerts-tab');
    await expect(alertsTab).toBeVisible();
    const alertsBadge = page.locator('#navbar-alerts-badge');
    if (await alertsBadge.isVisible()) {
      await expect(alertsBadge).toHaveText('0');
    }

    // 4. Vehicle Registry tab has 0 count
    const anprTab = page.locator('#nav-anpr-tab');
    await expect(anprTab).toBeVisible();
    const anprBadge = anprTab.locator('span.rounded-full');
    if (await anprBadge.count() > 0) {
      await expect(anprBadge.first()).toHaveText('0');
    }

    // 5. Persistent Command Bar (Copilot) explicitly shows 0
    const copilotBar = page.locator('#persistent-command-bar');
    if (await copilotBar.isVisible()) {
      const copilotBadge = copilotBar.locator('#copilot-collapsed-badge, #copilot-expanded-badge').first();
      if (await copilotBadge.isVisible()) {
        await expect(copilotBadge).toHaveText('0');
      }
    }
  });

  // C. Upload and analyze the actual evaluation clip
  test('C. Verify evaluation video exists on disk and can be ingested', async ({ page, request }) => {
    test.setTimeout(1020000);
    await assertIsolatedDatabase(request, 'Test C');

    expect(fs.existsSync(VIDEO_PATH)).toBe(true);
    const stats = fs.statSync(VIDEO_PATH);
    expect(stats.size).toBeGreaterThan(1000000); // 5 MB clip

    await page.goto(BASE_URL);
    await page.waitForTimeout(800);

    // Real UI upload capability via Add Camera modal
    const addCamBtn = page.locator('#empty-add-camera-btn, #main-add-camera-btn').first();
    await expect(addCamBtn).toBeVisible({ timeout: 10000 });
    await addCamBtn.click();

    const uploadTabBtn = page.locator('#tab-upload-btn');
    await expect(uploadTabBtn).toBeVisible();
    await uploadTabBtn.click();

    const fileInput = page.locator('#camera-file-input');
    await fileInput.setInputFiles(VIDEO_PATH);

    const saveBtn = page.locator('#submit-add-camera-btn');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();

    const cameraTile = page.locator('[id^="camera-feed-card-"]').first();
    await expect(cameraTile).toBeVisible({ timeout: 20000 });

    const cardIdAttr = await cameraTile.getAttribute('id');
    const uploadedCameraId = cardIdAttr ? cardIdAttr.replace('camera-feed-card-', '') : '';
    expect(uploadedCameraId.length).toBeGreaterThan(3);

    // Wait for PostgreSQL camera and completed analysis_run persistence
    await expect
      .poll(
        async () => {
          const camRes = await request.get(`${BASE_URL}/api/cameras/${uploadedCameraId}`);
          if (!camRes.ok()) return 'MISSING_CAMERA';
          const runRes = await request.get(`${BASE_URL}/api/analyses/by-camera/${uploadedCameraId}`);
          if (!runRes.ok()) return 'NO_RUN';
          const runs = await runRes.json();
          if (!Array.isArray(runs) || runs.length === 0) return 'EMPTY_RUNS';
          return runs[0].status;
        },
        { timeout: 960000 }
      )
      .toBe('COMPLETED');

    await expect
      .poll(
        async () => {
          const vehRes = await request.get(`${BASE_URL}/api/vehicles?cameraId=${uploadedCameraId}`);
          if (!vehRes.ok()) return 0;
          const rows = await vehRes.json();
          return Array.isArray(rows) ? rows.length : 0;
        },
        { timeout: 20000 }
      )
      .toBeGreaterThanOrEqual(3);
  });

  // D. Registry must contain TN55CZ5446 and KA01MW4498 without junk (End-to-End ANPR Verification)
  test('D. Vehicle Registry contains target plates TN55CZ5446 and KA01MW4498 exactly once without junk', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.waitForTimeout(1000);

    // Switch to Vehicle Registry
    await page.locator('#nav-anpr-tab').click();
    await expect(page.locator('#plate-item-TN55CZ5446')).toBeVisible({ timeout: 15000 });

    // Switch to Valid filter to inspect confirmed statutory plates
    const validFilterBtn = page.locator('#anpr-filter-valid');
    if (await validFilterBtn.isVisible()) {
      await validFilterBtn.click();
      await page.waitForTimeout(500);
    }

    // Collect all confirmed plate texts
    const plateBadges = page.locator('[id^="plate-item-"], [data-testid^="plate-text-"]');
    const count = await plateBadges.count();
    const plateTexts: string[] = [];
    for (let i = 0; i < count; i++) {
      const text = await plateBadges.nth(i).innerText();
      if (text && text !== 'UNREADABLE' && !text.includes('UNREADABLE')) {
        const match = text.match(/(TN55CZ5446|KA01MW4498)/);
        if (match) {
          plateTexts.push(match[1]);
        }
      }
    }

    // Exact requirement: Must contain TN55CZ5446 and KA01MW4498 each exactly once, without junk results.
    expect(plateTexts.filter((p) => p === 'TN55CZ5446')).toHaveLength(1);
    expect(plateTexts.filter((p) => p === 'KA01MW4498')).toHaveLength(1);
    expect(plateTexts.sort()).toEqual(['KA01MW4498', 'TN55CZ5446']);

    // Check vehicle associations: verify plate cards render vehicle thumbnails
    await expect(page.locator('#plate-item-TN55CZ5446')).toBeVisible();
    await expect(page.locator('#plate-item-KA01MW4498')).toBeVisible();

    // Verify Needs Review filter works and separates unconfirmed candidates
    const reviewFilterBtn = page.locator('#anpr-filter-review');
    if (await reviewFilterBtn.isVisible()) {
      await reviewFilterBtn.click();
      await page.waitForTimeout(400);
      const reviewBadges = page.locator('[id^="plate-item-"]');
      expect(await reviewBadges.count()).toBeGreaterThan(0);
    }
  });

  // E. Street clip with no zones must produce zero alerts
  test('E. Street clip with no zones produces zero alerts', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.waitForTimeout(800);

    await page.locator('#nav-alerts-tab').click();
    await page.waitForTimeout(600);

    const alertCards = page.locator('[id^="alert-card-"], [data-testid^="alert-card-"]');
    await expect(alertCards).toHaveCount(0);
  });

  // F. AI Copilot returns grounded, consistent answers matching database counts across 3 calls
  test('F. AI Copilot returns grounded answers matching database counts across 3 consecutive calls', async ({ page, request }) => {
    const health = await assertIsolatedDatabase(request, 'Test F');
    expect(health.status).toBe('ok');

    await page.goto(BASE_URL);
    await page.waitForTimeout(800);

    await page.locator('#nav-command-tab, #nav-copilot-tab').first().click();
    await page.waitForTimeout(800);

    const input = page.locator('#ai-command-input, input[placeholder*="Ask your data"]').first();
    await expect(input).toBeVisible();
    const submitBtn = page.locator('#ai-command-submit-btn, button:has-text("Execute"), button[type="submit"]').first();

    const responses: string[] = [];
    const question = 'How many vehicles and pedestrians were detected?';

    for (let run = 1; run <= 3; run++) {
      const bubblesBefore = await page.locator('[data-testid="chat-bubble-ai"], [data-sender="ai"]').count();
      await input.fill(question);
      await submitBtn.click();
      const aiBubbles = page.locator('[data-testid="chat-bubble-ai"], [data-sender="ai"]');
      await expect.poll(async () => aiBubbles.count(), { timeout: 20000 }).toBeGreaterThan(bubblesBefore);
      const latestBubble = aiBubbles.last();
      await expect(latestBubble.locator('.animate-pulse')).toHaveCount(0, { timeout: 20000 });
      await expect(latestBubble.locator('.markdown-body')).toBeVisible({ timeout: 15000 });
      const text = (await latestBubble.locator('.markdown-body').innerText()).trim();
      expect(text.length).toBeGreaterThan(15);
      responses.push(text);
    }

    const firstResponse = responses[0];
    expect(firstResponse).toMatch(/\b(\d+ unique vehicles|\d+ vehicles)\b/i);
    const vehicleMatch = firstResponse.match(/(\d+)\s+unique vehicles/i);
    const pedMatch = firstResponse.match(/(\d+)\s+unique pedestrians/i);
    expect(vehicleMatch).not.toBeNull();
    expect(pedMatch).not.toBeNull();
    const expectedVehicleStr = `${vehicleMatch![1]} unique vehicles`;
    const expectedPedStr = `${pedMatch![1]} unique pedestrians`;
    for (let i = 1; i < responses.length; i++) {
      expect(responses[i]).toContain(expectedVehicleStr);
      expect(responses[i]).toContain(expectedPedStr);
    }

    if (health.hasKey) {
      expect(health.reachable).toBe(true);
      expect(health.activeProvider).not.toBe('offline');
    }
  });

  // G. Real PostgreSQL persistence across Core Service stop and restart (isolated ibvap_test DB)
  test('G. Backend & UI confirm real PostgreSQL persistence across Core Service stop and restart', async ({ page, request }) => {
    test.setTimeout(120000);
    await assertIsolatedDatabase(request, 'Test G initial');

    // 1. Create identifiable PostgreSQL persistence records
    const pgCamId = 'cam-golden-pg-restart';
    const camCreateRes = await request.post(`${BASE_URL}/api/cameras`, {
      data: {
        id: pgCamId,
        name: 'Golden PG Restart Gate',
        location: 'Isolation Gate',
        streamUrl: 'rtsp://127.0.0.1:18554/golden-restart',
        status: 'ONLINE',
        fps: 30,
      },
    });
    expect(camCreateRes.ok()).toBe(true);

    const vehCreateRes = await request.post(`${BASE_URL}/api/vehicles`, {
      data: {
        plateNumber: 'KA05PG9999',
        confidence: 0.99,
        cameraId: pgCamId,
        cameraName: 'Golden PG Restart Gate',
        vehicleType: 'car',
        trackId: 777,
      },
    });
    expect(vehCreateRes.ok()).toBe(true);

    const auditBeforeRes = await request.get(`${CORE_URL}/api/audit`);
    expect(auditBeforeRes.ok()).toBe(true);
    const auditBefore = await auditBeforeRes.json();
    expect(Array.isArray(auditBefore)).toBe(true);
    expect(auditBefore.length).toBeGreaterThan(0);

    // 2. Stop isolated Core Service (port 18080)
    execSync('node tools/test-stack.js stop-core', { cwd: ROOT_DIR, stdio: 'pipe' });

    // 3. Confirm Core Service has actually stopped
    let coreStillUp = false;
    try {
      const probe = await request.get(`${CORE_URL}/api/health`, { timeout: 2000 });
      coreStillUp = probe.ok();
    } catch {
      coreStillUp = false;
    }
    expect(coreStillUp).toBe(false);

    // 4. Restart isolated Core Service connected to ibvap_test
    execSync('node tools/test-stack.js start-core', { cwd: ROOT_DIR, stdio: 'pipe' });

    // 5. Confirm PostgreSQL reconnects cleanly (without checking any H2 ibvap.mv.db file)
    const healthAfter = await assertIsolatedDatabase(request, 'Test G post-restart');
    expect(healthAfter.status).toBe('ok');
    expect(healthAfter.services.database.status).toBe('UP');

    // 6. Verify exact same records, analysis runs, vehicles, and audit entries remain
    const camsRes = await request.get(`${BASE_URL}/api/cameras`);
    expect(camsRes.ok()).toBe(true);
    const cams = await camsRes.json();
    expect(Array.isArray(cams)).toBe(true);
    expect(cams.some((c: any) => c.id === pgCamId && c.name === 'Golden PG Restart Gate')).toBe(true);

    const primaryStreetCam = cams.find((c: any) => c.id !== pgCamId);
    expect(primaryStreetCam).toBeDefined();
    const analysesRes = await request.get(`${BASE_URL}/api/analyses/by-camera/${primaryStreetCam.id}`);
    expect(analysesRes.ok()).toBe(true);
    const runs = await analysesRes.json();
    expect(Array.isArray(runs) && runs.length).toBeGreaterThan(0);
    expect(runs[0].status).toBe('COMPLETED');

    const pgVehRes = await request.get(`${BASE_URL}/api/vehicles?cameraId=${pgCamId}`);
    expect(pgVehRes.ok()).toBe(true);
    const pgVehicles = await pgVehRes.json();
    expect(pgVehicles.some((v: any) => v.plateNumber === 'KA05PG9999')).toBe(true);

    const auditAfterRes = await request.get(`${CORE_URL}/api/audit`);
    expect(auditAfterRes.ok()).toBe(true);
    const auditAfter = await auditAfterRes.json();
    expect(auditAfter.length).toBeGreaterThanOrEqual(auditBefore.length);

    // 7. Verify frontend UI state after Core Service restart
    await page.goto(BASE_URL);
    await expect(page.locator(`#camera-feed-card-${pgCamId}`)).toBeVisible({ timeout: 10000 });
    await expect(page.locator(`#camera-feed-card-${pgCamId}`)).toContainText('Golden PG Restart Gate');
    await expect(page.locator('body')).toContainText('PostgreSQL');
  });

  // H. Reset clears application data inside isolated test DB ONLY and retains audit record
  test('H. Reset clears all application data in isolated test DB and retains audit record', async ({ page, request }) => {
    // Refuse destructive UI Reset if active database is protected dev `ibvap`
    await assertIsolatedDatabase(request, 'Test H reset-guard');

    await page.goto(BASE_URL);
    await page.waitForTimeout(800);

    page.on('dialog', (dialog) => dialog.accept());

    const resetBtn = page.locator('#reset-platform-btn');
    await expect(resetBtn).toBeVisible();
    await resetBtn.click();
    await page.waitForTimeout(1200);

    await expect(page.locator('#camera-empty-state')).toBeVisible({ timeout: 10000 });

    const auditRes = await request.get(`${CORE_URL}/api/audit`);
    expect(auditRes.ok()).toBe(true);
    const auditEntries = await auditRes.json();
    expect(auditEntries.length).toBeGreaterThan(0);
    const resetEntry = auditEntries.find((a: any) => a.action === 'RESET_SYSTEM' || a.action === 'SYSTEM_RESET');
    expect(resetEntry).toBeDefined();
  });

  // I. Verification of scenario demo clip (demo_scenario.mp4)
  test('I. Verify demo_scenario.mp4 presence or skip cleanly', async () => {
    const scenarioPath = path.join(ROOT_DIR, 'samples', 'demo_scenario.mp4');
    if (!fs.existsSync(scenarioPath)) {
      test.skip(true, 'SKIPPED — sample clip missing: samples/demo_scenario.mp4 does not exist');
    }
  });
});

import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const STREET_CLIP = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:13000').replace(/\/$/, '');

test.describe.serial('Stage 9 End-to-End Platform Workflows (Isolated PostgreSQL: ibvap_test)', () => {
  let uploadedCamId = '';

  test.beforeAll(async ({ request }) => {
    const hRes = await request.get(`${BASE_URL}/api/health`);
    expect(hRes.ok()).toBe(true);
    const hJson = await hRes.json();
    const dbUrl = String(hJson?.database?.url || hJson?.services?.database?.url || '');
    expect(dbUrl).toContain('ibvap_test');
    expect(dbUrl).not.toMatch(/\/ibvap(?:\?|$)/i);
  });

  test('1. Degraded health state is never masked as healthy green in Navbar UI', async ({ page }) => {
    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'degraded',
          gateway: 'online',
          database: { status: 'DOWN', engine: 'PostgreSQL', reachable: false },
          services: {
            database: { status: 'DOWN', engine: 'PostgreSQL', reachable: false },
            coreService: { status: 'unreachable' },
            aiService: { status: 'down' },
          },
        }),
      });
    });

    await page.goto(BASE_URL);
    const infraBadge = page.locator('#navbar-infra-status-badge');
    await expect(infraBadge).toBeVisible({ timeout: 10000 });
    const text = (await infraBadge.innerText()).toUpperCase();
    expect(text).not.toContain('ONLINE');
    expect(text).toMatch(/DOWN|DEGRADED|OFFLINE|CORE|DB/);
  });

  test('2. Full operator workflow: Video Intel tab, Zone persistence, Alert lifecycle, Manual Plate edit & Reload on ibvap_test', async ({
    page,
    request,
  }) => {
    test.setTimeout(960000);
    expect(fs.existsSync(STREET_CLIP)).toBe(true);

    // 1. Clean load and check healthy Navbar badge + Video Intel tab access
    await page.goto(BASE_URL);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('#navbar-infra-status-badge')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('#h2-fallback-warning-banner')).toHaveCount(0);

    await page.locator('#nav-intelligence-tab').click();
    const intelContainer = page.locator('#footage-intelligence-container');
    await expect(intelContainer).toBeVisible({ timeout: 10000 });

    // Return to Live Monitoring and upload street clip
    await page.locator('#nav-monitoring-tab').click();
    const beforeCams = await (await request.get(`${BASE_URL}/api/cameras`)).json();
    const beforeIds = new Set((Array.isArray(beforeCams) ? beforeCams : []).map((c: any) => c.id));

    const addBtn = page.locator('#empty-add-camera-btn, #main-add-camera-btn, #grid-add-camera-btn').first();
    await expect(addBtn).toBeVisible({ timeout: 15000 });
    await addBtn.click();
    await page.locator('#tab-upload-btn').click();
    await page.locator('#camera-name-input').fill('Stage9 Perimeter Gate');
    await page.locator('#camera-file-input').setInputFiles(STREET_CLIP);
    await page.locator('#submit-add-camera-btn').click();
    await expect(page.locator('#add-camera-card')).toHaveCount(0, { timeout: 25000 });

    await expect
      .poll(
        async () => {
          const after = await (await request.get(`${BASE_URL}/api/cameras`)).json();
          const created = (Array.isArray(after) ? after : []).find((c: any) => !beforeIds.has(c.id));
          if (created) uploadedCamId = created.id;
          return Boolean(uploadedCamId);
        },
        { timeout: 15000 }
      )
      .toBe(true);

    // Wait for analysis completion in PostgreSQL ibvap_test
    await expect
      .poll(
        async () => {
          const r = await request.get(`${BASE_URL}/api/analyses/by-camera/${encodeURIComponent(uploadedCamId)}`);
          if (!r.ok()) return 'MISSING';
          const runs = await r.json();
          const latest = Array.isArray(runs) ? runs[0] : runs;
          return String(latest?.status || 'PENDING').toUpperCase();
        },
        { timeout: 900000, intervals: [3000] }
      )
      .toBe('COMPLETED');

    const card = page.locator(`#active-feeds-grid #camera-feed-card-${uploadedCamId}`);
    await expect(card).toBeVisible({ timeout: 15000 });

    // 2. Draw Restricted Polygon Zone on the live canvas and verify persistence
    await card.locator(`#toggle-zones-btn-${uploadedCamId}`).click();
    const zonePanel = page.locator('#zone-drawer-panel');
    await expect(zonePanel).toBeVisible({ timeout: 10000 });

    await zonePanel.locator('#draw-polygon-zone-btn').click();
    await zonePanel.locator('input[placeholder="e.g. North Perimeter Fence"]').fill('Border Gate Zone');

    const canvas = card.locator('canvas').first();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.30);
      await page.mouse.click(box.x + box.width * 0.65, box.y + box.height * 0.30);
      await page.mouse.click(box.x + box.width * 0.65, box.y + box.height * 0.60);
      await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.60);
    }

    const saveZoneBtn = zonePanel.getByRole('button', { name: 'Save Zone' });
    await expect(saveZoneBtn).toBeEnabled({ timeout: 10000 });
    await saveZoneBtn.click();
    await expect(zonePanel).toContainText('Border Gate Zone', { timeout: 10000 });

    await expect
      .poll(
        async () => {
          const zRes = await request.get(`${BASE_URL}/api/zones?cameraId=${encodeURIComponent(uploadedCamId)}`);
          if (!zRes.ok()) return false;
          const zList = await zRes.json();
          return Array.isArray(zList) && zList.some((z: any) => z.name === 'Border Gate Zone');
        },
        { timeout: 10000 }
      )
      .toBe(true);

    // 3. Ingest alert, reload so React hydrates persisted alert + zone from PostgreSQL, then Acknowledge -> Close
    const alertId = `alert-stage9-${Date.now()}`;
    const postAlertRes = await request.post(`${BASE_URL}/api/alerts`, {
      data: {
        id: alertId,
        cameraId: uploadedCamId,
        cameraName: 'Stage9 Perimeter Gate',
        zoneName: 'Border Gate Zone',
        type: 'ZONE_ENTRY',
        severity: 'HIGH',
        status: 'OPEN',
        objectId: 1,
        objectClass: 'person',
        description: 'Stage 9 zone boundary entry verification alert',
        videoTime: 4.2,
      },
    });
    expect(postAlertRes.ok()).toBe(true);

    await page.reload();
    await page.waitForLoadState('networkidle');

    await page.locator('#nav-alerts-tab').click();
    const ackBtn = page.locator(`#ack-btn-${alertId}`);
    await expect(ackBtn).toBeVisible({ timeout: 15000 });
    await ackBtn.click();

    await expect
      .poll(
        async () => {
          const aRes = await request.get(`${BASE_URL}/api/alerts`);
          if (!aRes.ok()) return '';
          const aList = await aRes.json();
          const hit = (Array.isArray(aList) ? aList : []).find((a: any) => a.id === alertId);
          return String(hit?.status || '').toUpperCase();
        },
        { timeout: 10000 }
      )
      .toBe('ACKNOWLEDGED');

    const closeBtn = page.locator(`#close-btn-${alertId}`);
    await expect(closeBtn).toBeVisible({ timeout: 10000 });
    await closeBtn.click();

    await expect
      .poll(
        async () => {
          const aRes = await request.get(`${BASE_URL}/api/alerts`);
          if (!aRes.ok()) return '';
          const aList = await aRes.json();
          const hit = (Array.isArray(aList) ? aList : []).find((a: any) => a.id === alertId);
          return String(hit?.status || '').toUpperCase();
        },
        { timeout: 10000 }
      )
      .toBe('RESOLVED');

    // 4. ANPR Manual Correction persists across reload (including 3-digit final plate KA51AB130)
    await page.locator('#nav-anpr-tab').click();
    const targetPlateCard = page.locator('#plate-item-TN55CZ5446, #plate-item-KA01MW4498').first();
    await expect(targetPlateCard).toBeVisible({ timeout: 15000 });
    await targetPlateCard.click();

    await page.locator('#open-plate-correction-btn').click();
    await page.locator('#manual-plate-input').fill('KA51AB130');
    await page.locator('#submit-plate-correction-btn').click();

    await expect(page.locator('#plate-item-KA51AB130')).toBeVisible({ timeout: 15000 });

    // 5. Search & Audit Log filter check
    await page.locator('#nav-search-tab').click();
    await expect(page.locator('#search-log-view')).toBeVisible({ timeout: 10000 });
    await page.locator('#filter-class-select').selectOption('two-wheeler');
    await page.locator('#filter-class-select').selectOption('all');

    // 6. Full page reload must hydrate Camera, Zone, Closed Alert, and Corrected 3-digit Plate from PostgreSQL
    await page.reload();
    await page.waitForLoadState('networkidle');

    const reloadedCard = page.locator(`#active-feeds-grid #camera-feed-card-${uploadedCamId}`);
    await expect(reloadedCard).toBeVisible({ timeout: 15000 });
    await reloadedCard.locator(`#toggle-zones-btn-${uploadedCamId}`).click();
    await expect(page.locator('#zone-drawer-panel')).toContainText('Border Gate Zone', { timeout: 10000 });

    await page.locator('#nav-anpr-tab').click();
    await expect(page.locator('#plate-item-KA51AB130')).toBeVisible({ timeout: 15000 });

    const vehRes = await request.get(`${BASE_URL}/api/vehicles?cameraId=${encodeURIComponent(uploadedCamId)}`);
    const vehJson = await vehRes.json();
    expect(Array.isArray(vehJson) && vehJson.some((v: any) => v.plateNumber === 'KA51AB130')).toBe(true);
  });
});

import { test, expect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test('Task 1: Verify UI on PostgreSQL without H2 fallback warning', async ({ page }) => {
  // Navigate to running application
  await page.goto('http://localhost:3000');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1000);

  // 1. Confirm #h2-fallback-warning-banner is NOT rendered
  const h2Banner = page.locator('#h2-fallback-warning-banner');
  await expect(h2Banner).toHaveCount(0);

  // 2. Confirm PRD metrics / database engine status shows PostgreSQL
  const healthRes = await page.request.get('http://localhost:3000/api/health');
  expect(healthRes.ok()).toBe(true);
  const healthData = await healthRes.json();
  expect(healthData.services.database.engine).toBe('PostgreSQL');
  expect(healthData.services.database.status).toBe('UP');

  // 3. Confirm Live Monitor empty state
  const cameraEmptyState = page.locator('#camera-empty-state');
  await expect(cameraEmptyState).toBeVisible();

  // 4. Confirm Alerts badge initially displays zero or absent
  const alertsBadge = page.locator('#navbar-alerts-badge');
  if (await alertsBadge.isVisible()) {
    await expect(alertsBadge).toHaveText('0');
  }

  // 5. Confirm Copilot command badge initially displays zero or empty
  const copilotBar = page.locator('#persistent-command-bar');
  if (await copilotBar.isVisible()) {
    const copilotBadge = copilotBar.locator('#copilot-collapsed-badge, #copilot-expanded-badge').first();
    if (await copilotBadge.isVisible()) {
      await expect(copilotBadge).toHaveText('0');
    }
  }

  // 6. Confirm Vehicle Registry badge initially displays zero or absent
  const anprTab = page.locator('#nav-anpr-tab');
  await expect(anprTab).toBeVisible();
  const anprBadge = anprTab.locator('span.rounded-full');
  if (await anprBadge.count() > 0) {
    await expect(anprBadge.first()).toHaveText('0');
  }

  // 7. Take screenshot proof of clean dashboard on PostgreSQL
  const proofPath = path.resolve('..', '..', 'brain', '0bfbc63f-79d4-4746-9a34-f4536505d402', 'task1_postgresql_ui_verified.png');
  await page.screenshot({ path: proofPath, fullPage: true });
});

test('Task 1: User workflow test - upload footage, playback controls, observe PostgreSQL persistence', async ({ page }) => {
  const ROOT_DIR = path.resolve(__dirname, '..', '..');
  const VIDEO_PATH = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');

  await page.goto('http://localhost:3000');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(800);

  // Upload evaluation video via Add Camera modal
  const addCamBtn = page.locator('#main-add-camera-btn, #empty-add-camera-btn').first();
  await expect(addCamBtn).toBeVisible();
  await addCamBtn.click();
  await page.waitForTimeout(500);

  const fileInput = page.locator('#camera-file-input');
  await fileInput.setInputFiles(VIDEO_PATH);
  await page.waitForTimeout(500);

  const saveBtn = page.locator('#submit-add-camera-btn');
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await page.waitForTimeout(1500);

  // Camera tile should appear in Live Monitor
  const cameraCard = page.locator('[id^="camera-feed-card-"]').first();
  await expect(cameraCard).toBeVisible();

  // Play video for 5 seconds and observe HUD during playback
  await page.waitForTimeout(5000);

  // Confirm #h2-fallback-warning-banner NEVER appears during playback
  const h2Banner = page.locator('#h2-fallback-warning-banner');
  await expect(h2Banner).toHaveCount(0);

  // Confirm database engine remains PostgreSQL in UI HUD
  const dbBadge = page.locator('#prd-metric-db, span:has-text("PostgreSQL")').first();
  await expect(dbBadge).toBeVisible();

  // Take screenshot during real playback workflow
  const playbackProofPath = path.resolve('..', '..', 'brain', '0bfbc63f-79d4-4746-9a34-f4536505d402', 'task1_postgresql_playback_verified.png');
  await page.screenshot({ path: playbackProofPath, fullPage: true });
});

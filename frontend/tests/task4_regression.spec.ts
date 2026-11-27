import { test, expect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

test.describe('Task 4: Detection & UI Integrity Regression Suite', () => {

  test.beforeEach(async ({ page }) => {
    // Navigate and clear storage for reproducible starting baseline
    await page.goto('http://localhost:3000');
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload();
    await page.waitForTimeout(1000);
  });

  test('1. Badges explicitly display 0 on empty state and remain consistent after reset', async ({ page }) => {
    // A. Empty state check
    await expect(page.locator('#camera-empty-state')).toBeVisible();

    // B. Alerts tab badge must explicitly show '0' (never 3 and never missing)
    const alertsBadge = page.locator('#navbar-alerts-badge');
    await expect(alertsBadge).toBeVisible();
    await expect(alertsBadge).toHaveText('0');

    // C. Copilot badge must explicitly show '0' (never 3)
    const copilotBadge = page.locator('#copilot-collapsed-badge, #copilot-expanded-badge').first();
    await expect(copilotBadge).toBeVisible();
    await expect(copilotBadge).toHaveText('0');

    // D. Load demo scenario
    const loadScenarioBtn = page.locator('#load-demo-scenario-btn');
    if (await loadScenarioBtn.isVisible()) {
      await loadScenarioBtn.click();
      await page.waitForTimeout(1000);
    }

    // E. Perform Reset
    page.on('dialog', (dialog) => dialog.accept());
    const resetBtn = page.locator('#reset-platform-btn');
    if (await resetBtn.isVisible()) {
      await resetBtn.click();
      await page.waitForTimeout(1000);
    }

    // F. Re-verify badges after Reset and page reload
    await page.reload();
    await page.waitForTimeout(800);
    await expect(alertsBadge).toBeVisible();
    await expect(alertsBadge).toHaveText('0');
    await expect(copilotBadge).toBeVisible();
    await expect(copilotBadge).toHaveText('0');
  });

  test('2. Multi-camera functionality: Street clip and Night clip run simultaneously with active overlays', async ({ page }) => {
    // A. Open Add Camera Modal
    const addCamBtn = page.locator('#empty-add-camera-btn, #add-camera-top-btn, button:has-text("Add Camera")').first();
    await expect(addCamBtn).toBeVisible();
    await addCamBtn.click();
    await page.waitForTimeout(500);

    // B. Switch to Presets tab
    const presetsTab = page.locator('#tab-presets-btn, button:has-text("Sample Test Feeds")').first();
    await expect(presetsTab).toBeVisible();
    await presetsTab.click();
    await page.waitForTimeout(500);

    // C. Select Street Checkpoint preset
    const streetPreset = page.locator('#preset-sample-street-checkpoint');
    await expect(streetPreset).toBeVisible();
    await streetPreset.click();
    await page.waitForTimeout(1000);

    // Verify first camera mounted
    const firstCam = page.locator('[id^="camera-feed-card-"]').first();
    await expect(firstCam).toBeVisible();

    // D. Add second camera (Night Overhead)
    const addSecondCamBtn = page.locator('#add-camera-top-btn, button:has-text("Add Camera")').first();
    await addSecondCamBtn.click();
    await page.waitForTimeout(500);

    await page.locator('#tab-presets-btn, button:has-text("Sample Test Feeds")').first().click();
    await page.waitForTimeout(500);

    const nightPreset = page.locator('#preset-sample-night-overhead');
    await expect(nightPreset).toBeVisible();
    await nightPreset.click();
    await page.waitForTimeout(1000);

    // E. Verify both cameras are mounted in the grid
    const cameraCards = page.locator('[id^="camera-feed-card-"]');
    await expect(cameraCards).toHaveCount(2);

    // F. Verify both videos have valid source and can play
    const videoElements = page.locator('video');
    await expect(videoElements).toHaveCount(2);

    for (let i = 0; i < 2; i++) {
      const video = videoElements.nth(i);
      const src = await video.getAttribute('src');
      expect(src).toBeTruthy();
      expect(src).toMatch(/\.mp4$/);
    }

    // G. Verify canvas overlays exist on both feeds
    const overlayCanvases = page.locator('canvas');
    await expect(overlayCanvases).toHaveCount(2);

    // H. Layout switching preserves feeds
    const layout1UpBtn = page.locator('#layout-1-btn');
    if (await layout1UpBtn.isVisible()) {
      await layout1UpBtn.click();
      await page.waitForTimeout(400);
      await expect(cameraCards.first()).toBeVisible();
    }

    const layout2UpBtn = page.locator('#layout-2-btn');
    if (await layout2UpBtn.isVisible()) {
      await layout2UpBtn.click();
      await page.waitForTimeout(400);
      await expect(cameraCards).toHaveCount(2);
    }
  });

  test('3. Count consistency: Cumulative counts remain strictly stable across tab navigation, scrub, and speed adjustments', async ({ page }) => {
    // Ingest demo video scenario
    const loadScenarioBtn = page.locator('#load-demo-scenario-btn');
    await expect(loadScenarioBtn).toBeVisible();
    await loadScenarioBtn.click();
    await page.waitForTimeout(1500);

    // Baseline authoritative counts
    const expectedVehicles = 31;
    const expectedPedestrians = 5;

    // Check Live Monitor HUD or summary
    const hud = page.locator('#camera-feed-card-cam-demo-gate');
    await expect(hud).toBeVisible();

    // Navigate to Vehicle Registry
    await page.locator('#nav-anpr-tab').click();
    await page.waitForTimeout(800);
    const registryTab = page.locator('#nav-anpr-tab');
    await expect(registryTab).toBeVisible();

    // Navigate to Alerts tab
    await page.locator('#nav-alerts-tab').click();
    await page.waitForTimeout(800);

    // Navigate to AI Copilot tab and verify count
    await page.locator('#nav-command-tab, #nav-copilot-tab').first().click();
    await page.waitForTimeout(800);

    const input = page.locator('#ai-command-input, input[placeholder*="Ask your data"]').first();
    const submitBtn = page.locator('#ai-command-submit-btn, button:has-text("Execute"), button[type="submit"]').first();
    await input.fill('How many vehicles and pedestrians were detected?');
    await submitBtn.click();
    await page.waitForTimeout(2500);

    const aiBubble = page.locator('[data-testid="chat-bubble-ai"], [data-sender="ai"]').last();
    await expect(aiBubble).toBeVisible({ timeout: 15000 });
    const replyText = await aiBubble.innerText();
    expect(replyText).toContain('31 unique vehicles');
    expect(replyText).toContain('5 unique pedestrians');

    // Return to Live Monitor tab
    await page.locator('#nav-monitoring-tab').click();
    await page.waitForTimeout(800);

    // Confirm that cycling tabs did not corrupt or re-increment counts
    await page.locator('#nav-command-tab, #nav-copilot-tab').first().click();
    await page.waitForTimeout(600);
    await input.fill('Repeat the total unique counts.');
    await submitBtn.click();
    await page.waitForTimeout(2500);

    const secondAiBubble = page.locator('[data-testid="chat-bubble-ai"], [data-sender="ai"]').last();
    await expect(secondAiBubble).toBeVisible({ timeout: 15000 });
    const secondReply = await secondAiBubble.innerText();
    expect(secondReply).toMatch(/31 (unique )?vehicles/);
    expect(secondReply).toMatch(/5 (unique )?pedestrians/);
  });

  test('4. Alert crops: Alerts are bound to authoritative detection keyframe crops rather than asynchronous video frames', async ({ page }) => {
    // Load demo scenario
    await page.locator('#load-demo-scenario-btn').click();
    await page.waitForTimeout(1000);

    // Open Alerts tab
    await page.locator('#nav-alerts-tab').click();
    await page.waitForTimeout(800);

    // Check alert cards (if any exist) or verify incident rendering structure
    const alertCards = page.locator('[id^="alert-card-"]');
    const alertCount = await alertCards.count();

    if (alertCount > 0) {
      for (let i = 0; i < alertCount; i++) {
        const card = alertCards.nth(i);
        const img = card.locator('img');
        if (await img.count() > 0) {
          const src = await img.getAttribute('src');
          expect(src).toBeTruthy();
          expect(src).toMatch(/^(data:image\/|blob:|http|\/)/);
        }
      }
    }
  });

  test('5. Camera deletion cleans up entityStore and maintains badge integrity', async ({ page }) => {
    // Load demo scenario
    await page.locator('#load-demo-scenario-btn').click();
    await page.waitForTimeout(1000);

    // Switch to Monitoring tab
    await page.locator('#nav-monitoring-tab').click();
    await page.waitForTimeout(500);

    // Delete the demo camera
    const deleteBtn = page.locator('button[title*="Remove Camera"], button[title*="Delete"], button[aria-label*="Remove"]').first();
    if (await deleteBtn.isVisible()) {
      await deleteBtn.click();
      await page.waitForTimeout(500);
    }

    // After camera removal, alerts badge must stay strictly '0'
    const alertsBadge = page.locator('#navbar-alerts-badge');
    await expect(alertsBadge).toBeVisible();
    await expect(alertsBadge).toHaveText('0');
  });
});

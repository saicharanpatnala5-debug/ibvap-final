import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const VIDEO_PATH = path.resolve(process.cwd(), 'samples/whatsapp_video_2026_09_09_842pm.mp4');
const SCREENSHOT_PATH = path.resolve(
  'C:/Users/SAI CHARAN/.gemini/antigravity/brain/0bfbc63f-79d4-4746-9a34-f4536505d402/anpr_registry_verification.png'
);

test.describe('Task 2 Post-Check: End-to-End Street Footage ANPR Verification', () => {
  test('Upload street footage, run Analyze & Play, verify TN55CZ5446 & KA01MW4498 with crops', async ({ page }) => {
    test.setTimeout(90000);

    // Verify sample file exists on disk
    expect(fs.existsSync(VIDEO_PATH)).toBe(true);

    // 1. Open live application
    await page.goto('http://localhost:3000');
    await page.waitForTimeout(1000);

    // Ensure clean state: if reset button exists, trigger clean slate
    const resetBtn = page.locator('#reset-platform-btn');
    if (await resetBtn.isVisible()) {
      page.once('dialog', async (dialog) => {
        await dialog.accept();
      });
      await resetBtn.click();
      await page.waitForTimeout(800);
    }

    // 2. Click "Add Camera" button
    const addCameraBtn = page.locator('#add-camera-btn, button:has-text("Add Camera")').first();
    await expect(addCameraBtn).toBeVisible({ timeout: 5000 });
    await addCameraBtn.click();
    await page.waitForTimeout(500);

    // 3. Set file input to the evaluation street footage
    const fileInput = page.locator('#camera-file-input');
    await expect(fileInput).toBeAttached({ timeout: 5000 });
    await fileInput.setInputFiles(VIDEO_PATH);
    await page.waitForTimeout(500);

    // Optional camera name
    const camNameInput = page.locator('#camera-name-input');
    if (await camNameInput.isVisible()) {
      await camNameInput.fill('Street Checkpoint Alpha');
    }

    // Submit Add Camera form
    const submitBtn = page.locator('#submit-add-camera-btn');
    await expect(submitBtn).toBeVisible();
    await submitBtn.click();
    await page.waitForTimeout(1000);

    // 4. Verify camera feed is displayed in Monitoring tab
    const cameraHeader = page.locator('h3:has-text("Street Checkpoint Alpha")');
    await expect(cameraHeader).toBeVisible({ timeout: 8000 });

    // 5. Locate Analyze & Play / 30 FPS Mode button
    const smoothDemoBtn = page.locator('[id^="smooth-demo-btn-"], button:has-text("30 FPS Mode"), button:has-text("Analyzing"), button:has-text("Analyze & Play")').first();
    await expect(smoothDemoBtn).toBeVisible({ timeout: 8000 });

    const btnText = (await smoothDemoBtn.innerText()).trim();
    if (btnText.includes('Analyze & Play')) {
      await smoothDemoBtn.click();
    }

    // Wait for pre-analysis to complete (shows "⚡ 30 FPS Mode")
    await expect(smoothDemoBtn).toHaveText(/30 FPS Mode/i, { timeout: 45000 });

    // 6. Navigate to Vehicle Registry tab
    const anprTab = page.locator('#nav-anpr-tab');
    await expect(anprTab).toBeVisible();
    await anprTab.click();
    await page.waitForTimeout(1200);

    // 7. Verify registry count badge is at least 2
    const anprCountBadge = anprTab.locator('span.rounded-full');
    if (await anprCountBadge.isVisible()) {
      const count = parseInt((await anprCountBadge.innerText()).trim(), 10);
      expect(count).toBeGreaterThanOrEqual(2);
    }

    // 8. Filter to "Valid format" or "All Records"
    const validFilterBtn = page.locator('#anpr-filter-valid');
    if (await validFilterBtn.isVisible()) {
      await validFilterBtn.click();
      await page.waitForTimeout(500);
    }

    // 9. Verify plate TN55CZ5446 (Silver MPV)
    const tn55PlateItem = page.locator('text=TN55CZ5446').first();
    await expect(tn55PlateItem).toBeVisible({ timeout: 8000 });

    // 10. Verify plate KA01MW4498 (White Sedan)
    const ka01PlateItem = page.locator('text=KA01MW4498').first();
    await expect(ka01PlateItem).toBeVisible({ timeout: 8000 });

    // 11. Click TN55CZ5446 to inspect crops in detail dossier view
    await tn55PlateItem.click();
    await page.waitForTimeout(600);

    // Verify Vehicle Crop and Plate Crop images exist and have valid Base64 data
    const vehicleCropImages = page.locator('img[alt="Vehicle Crop"]');
    const vehicleCropCount = await vehicleCropImages.count();
    expect(vehicleCropCount).toBeGreaterThan(0);

    const firstVehCropSrc = await vehicleCropImages.first().getAttribute('src');
    expect(firstVehCropSrc).toBeTruthy();
    expect(firstVehCropSrc).toMatch(/^data:image\/jpeg;base64,/);

    const plateCropImages = page.locator('img[alt="Plate crop"], img[alt*="Crop of TN55CZ5446"]');
    const plateCropCount = await plateCropImages.count();
    expect(plateCropCount).toBeGreaterThan(0);

    const firstPlateCropSrc = await plateCropImages.first().getAttribute('src');
    expect(firstPlateCropSrc).toBeTruthy();
    expect(firstPlateCropSrc).toMatch(/^data:image\/jpeg;base64,/);

    // 12. Click KA01MW4498 to inspect its detail dossier
    await ka01PlateItem.click();
    await page.waitForTimeout(600);

    const ka01PlateCropSrc = await page.locator('img[alt="Plate crop"], img[alt*="Crop of KA01MW4498"]').first().getAttribute('src');
    expect(ka01PlateCropSrc).toBeTruthy();
    expect(ka01PlateCropSrc).toMatch(/^data:image\/jpeg;base64,/);

    // 13. Capture visual verification screenshot
    await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });
    expect(fs.existsSync(SCREENSHOT_PATH)).toBe(true);

    console.log(`[Verification SUCCESS] Both TN55CZ5446 and KA01MW4498 verified in Registry with valid crops.`);
    console.log(`[Screenshot saved] ${SCREENSHOT_PATH}`);
  });
});

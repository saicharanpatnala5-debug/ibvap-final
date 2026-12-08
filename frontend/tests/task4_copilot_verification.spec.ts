import { test, expect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const VIDEO_PATH = path.join(ROOT_DIR, 'samples', 'whatsapp_video_2026_09_09_842pm.mp4');
const ARTIFACT_DIR = path.resolve('C:\\Users\\SAI CHARAN\\.gemini\\antigravity\\brain\\0bfbc63f-79d4-4746-9a34-f4536505d402');

test.describe.serial('Task 4: Copilot, Offline Scene Analysis and Gateway Stability Verification', () => {

  test('I-02 & I-08: Complete Copilot Offline Intelligence, Gateway Stability & Chat Integrity', async ({ page }) => {
    test.setTimeout(180000);

    // 1. Navigate to application
    await page.goto('http://localhost:3000');
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(1000);

    // 2. Clean slate reset if available
    const resetBtn = page.locator('#reset-platform-btn');
    if (await resetBtn.isVisible()) {
      page.once('dialog', async (dialog) => {
        await dialog.accept();
      });
      await resetBtn.click();
      await page.waitForTimeout(1000);
    }

    // 3. Upload street clip via Add Camera modal (user's real workflow)
    const addCamBtn = page.locator('#main-add-camera-btn, #empty-add-camera-btn, button:has-text("Add Camera")').first();
    await expect(addCamBtn).toBeVisible({ timeout: 5000 });
    await addCamBtn.click();
    await page.waitForTimeout(500);

    const fileInput = page.locator('#camera-file-input');
    await fileInput.setInputFiles(VIDEO_PATH);
    await page.waitForTimeout(500);

    const saveBtn = page.locator('#submit-add-camera-btn');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await page.waitForTimeout(2000);

    // 4. Verify Camera Card appears in Live Monitor
    const cameraCard = page.locator('[id^="camera-feed-card-"]').first();
    await expect(cameraCard).toBeVisible({ timeout: 8000 });

    // 5. Start playback using normal controls
    const video = cameraCard.locator('video').first();
    await expect(video).toBeVisible();
    await video.evaluate((vid: HTMLVideoElement) => {
      vid.currentTime = 0.5;
      return vid.play();
    });

    // Let playback run for 5 seconds
    await page.waitForTimeout(5000);

    // 6. Switch to AI Copilot tab
    const copilotTab = page.locator('#nav-command-tab, #nav-copilot-tab').first();
    await expect(copilotTab).toBeVisible();
    await copilotTab.click();
    await page.waitForTimeout(1500);

    // 7. Verify Gateway Down badge does NOT flicker over 6 seconds
    console.log('Verifying Gateway Down badge does not flicker...');
    for (let check = 0; check < 6; check++) {
      const pageText = await page.innerText('body');
      expect(pageText).not.toContain('Gateway Down');
      expect(pageText).not.toContain('Gateway unreachable');
      await page.waitForTimeout(1000);
    }
    console.log('Gateway status indicator remained completely stable (no flickering).');

    // 8. Test all 7 quick-action chips offline
    const input = page.locator('#ai-command-input, input[placeholder*="Ask your data"]').first();
    await expect(input).toBeVisible();
    const submitBtn = page.locator('#ai-command-submit-btn, button:has-text("Execute"), button[type="submit"]').first();

    const askQuestion = async (query: string): Promise<string> => {
      await input.fill(query);
      await submitBtn.click();
      await page.waitForTimeout(2000);
      const aiBubbles = page.locator('[data-testid="chat-bubble-ai"]');
      const latestBubble = aiBubbles.last();
      await expect(latestBubble).toBeVisible({ timeout: 15000 });
      return (await latestBubble.innerText()).trim();
    };

    // Chip 1: Explain what's going on
    console.log('Testing Chip 1: Explain what\'s going on...');
    const reply1 = await askQuestion("Explain what's going on in the footage");
    expect(reply1).not.toContain('Offline mode: NO_API_KEY');
    expect(reply1).toContain('32 unique vehicles');
    expect(reply1).toContain('5 pedestrians');
    expect(reply1).toContain('37 unique tracks');
    expect(reply1).toContain('TN55CZ5446');
    expect(reply1).toContain('KA01MW4498');
    expect(reply1).toContain('HR51AZ3919');

    // Chip 2: How many vehicles and pedestrians?
    console.log('Testing Chip 2: How many vehicles and pedestrians...');
    const reply2 = await askQuestion("How many vehicles and pedestrians were detected?");
    expect(reply2).toContain('32 unique vehicles');
    expect(reply2).toContain('Cars: 25');
    expect(reply2).toContain('Two-Wheelers: 6');
    expect(reply2).toContain('Auto-Rickshaws: 1');
    expect(reply2).toContain('5 unique pedestrians');
    expect(reply2).toContain('37 tracks');

    // Chip 3: Why did the alert fire?
    console.log('Testing Chip 3: Why did the alert fire...');
    const reply3 = await askQuestion("Why did the alert fire?");
    expect(reply3).toContain('No security alerts or virtual zone breaches were triggered');
    expect(reply3).not.toContain('Pedestrian #10');

    // Chip 4: Show license plates read and needing review
    console.log('Testing Chip 4: Show license plates read and review...');
    const reply4 = await askQuestion("Show license plates read and needing review");
    expect(reply4).toContain('TN55CZ5446');
    expect(reply4).toContain('KA01MW4498');
    expect(reply4).toContain('HR51AZ3919');
    expect(reply4).toContain('KA01MV66');
    expect(reply4).toContain('KA03JS50');
    expect(reply4).not.toContain('UNREADBA');

    // Chip 5: What happened at 10 seconds?
    console.log('Testing Chip 5: What happened at 10s...');
    const reply5 = await askQuestion("What happened at 10s?");
    expect(reply5).toContain('Video Time Event ($t = 10.0$s)');
    expect(reply5).toContain('8 vehicles');
    expect(reply5).toContain('TN55CZ5446');
    expect(reply5).toContain('KA01MW4498');
    expect(reply5).toContain('HR51AZ3919');

    // Chip 6: Which zone had security activity?
    console.log('Testing Chip 6: Which zone had security activity...');
    const reply6 = await askQuestion("Which zone had security activity?");
    expect(reply6).toContain('No virtual security zones are currently configured');

    // Chip 7: Recommend action
    console.log('Testing Chip 7: Recommend action...');
    const reply7 = await askQuestion("Recommend action");
    expect(reply7).toContain('Audit Low-Confidence Plates');
    expect(reply7).toContain('KA01MV66');
    expect(reply7).toContain('Two-Wheeler Monitoring');

    // 9. Verify Count Stability across Scrubbing / Looping
    console.log('Testing count stability across video scrubbing and looping...');
    // Scrub video to 2.0s
    await video.evaluate((vid: HTMLVideoElement) => {
      vid.currentTime = 2.0;
    });
    const scrubReply1 = await askQuestion("How many vehicles and pedestrians were detected?");

    // Scrub video to 11.5s
    await video.evaluate((vid: HTMLVideoElement) => {
      vid.currentTime = 11.5;
    });
    const scrubReply2 = await askQuestion("How many vehicles and pedestrians were detected?");

    // Scrub video back to 0.5s
    await video.evaluate((vid: HTMLVideoElement) => {
      vid.currentTime = 0.5;
    });
    const scrubReply3 = await askQuestion("How many vehicles and pedestrians were detected?");

    // All three must report identical 32 unique vehicles and 5 unique pedestrians
    expect(scrubReply1).toContain('32 unique vehicles');
    expect(scrubReply1).toContain('5 unique pedestrians');
    expect(scrubReply2).toContain('32 unique vehicles');
    expect(scrubReply2).toContain('5 unique pedestrians');
    expect(scrubReply3).toContain('32 unique vehicles');
    expect(scrubReply3).toContain('5 unique pedestrians');
    console.log('Count stability confirmed across video playback positions.');

    // 10. Test Chat Clear / New Session (Issue I-08)
    console.log('Testing New Session / Clear chat action...');
    const clearChatBtn = page.locator('#copilot-clear-chat-btn, button:has-text("New Session"), button:has-text("Clear")').first();
    if (await clearChatBtn.isVisible()) {
      await clearChatBtn.click();
      await page.waitForTimeout(1000);
      const bubblesAfterClear = page.locator('[data-testid="chat-bubble-ai"]');
      expect(await bubblesAfterClear.count()).toBe(1); // Only the fresh welcome message
      const welcomeText = await bubblesAfterClear.first().innerText();
      expect(welcomeText).toContain('IBVAP AI Command Center is active');
    }

    // 11. Capture proof screenshot
    const screenshotPath = path.join(ARTIFACT_DIR, 'task4_copilot_ui_verified.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`Saved proof screenshot to ${screenshotPath}`);
  });
});

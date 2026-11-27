import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';

const VIDEO_PATH = path.resolve(process.cwd(), 'samples/whatsapp_video_2026_09_09_842pm.mp4');
const SCREENSHOT_PATH = path.resolve(
  'C:/Users/SAI CHARAN/.gemini/antigravity/brain/0bfbc63f-79d4-4746-9a34-f4536505d402/copilot_verification.png'
);

test.describe('Task 3: AI Copilot Evaluation and Verification', () => {
  test('Inspect Provider Health, ask Question 1 & Question 2, test count consistency', async ({ page }) => {
    test.setTimeout(120000);

    const consoleLogs: string[] = [];
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      } else {
        consoleLogs.push(msg.text());
      }
    });

    // 1. Verify provider connectivity via existing /api/health
    const healthRes = await page.request.get('http://localhost:3000/api/health');
    expect(healthRes.ok()).toBe(true);
    const healthData = await healthRes.json();
    console.log('[Task 3 Step 1: Provider Status]', {
      provider: healthData.provider,
      activeProvider: healthData.activeProvider,
      model: healthData.model,
      hasKey: healthData.hasKey,
      hasGeminiKey: healthData.hasGeminiKey,
      geminiReachable: healthData.geminiReachable,
      lastErrorCode: healthData.lastErrorCode,
    });

    // 2. Open live application
    await page.goto('http://localhost:3000');
    await page.waitForTimeout(1000);

    // 3. Ingest street video
    const addCameraBtn = page.locator('#add-camera-btn, button:has-text("Add Camera")').first();
    await expect(addCameraBtn).toBeVisible({ timeout: 5000 });
    await addCameraBtn.click();
    await page.waitForTimeout(500);

    const fileInput = page.locator('#camera-file-input');
    await fileInput.setInputFiles(VIDEO_PATH);
    await page.waitForTimeout(500);

    const submitBtn = page.locator('#submit-add-camera-btn');
    await submitBtn.click();
    await page.waitForTimeout(1000);

    // Wait for pre-analysis to finish
    const smoothDemoBtn = page.locator('[id^="smooth-demo-btn-"], button:has-text("30 FPS Mode"), button:has-text("Analyzing"), button:has-text("Analyze & Play")').first();
    await expect(smoothDemoBtn).toBeVisible({ timeout: 8000 });
    const btnText = (await smoothDemoBtn.innerText()).trim();
    if (btnText.includes('Analyze & Play')) {
      await smoothDemoBtn.click();
    }
    await expect(smoothDemoBtn).toHaveText(/30 FPS Mode/i, { timeout: 45000 });

    // 4. Navigate to AI Copilot tab
    const copilotTab = page.locator('#nav-copilot-tab, button:has-text("AI Copilot")').first();
    await expect(copilotTab).toBeVisible();
    await copilotTab.click();
    await page.waitForTimeout(1000);

    // 5. Ask Question 1: "Explain what's going on in the footage."
    const inputArea = page.locator('input[placeholder*="Ask your data"], textarea[placeholder*="Ask your data"]').first();
    await expect(inputArea).toBeVisible({ timeout: 5000 });

    console.log('\n--- EXECUTING QUESTION 1 ---');
    const q1Start = Date.now();
    await inputArea.fill("Explain what's going on in the footage.");
    const sendBtn = page.locator('button:has-text("Execute"), button[type="submit"]').first();
    await sendBtn.click();

    // Wait for response to finish streaming
    await page.waitForTimeout(2000);
    const q1AiMsg = page.locator('[data-sender="ai"], [data-testid="chat-bubble-ai"]').last();
    await expect(q1AiMsg).toBeVisible({ timeout: 15000 });

    const q1Latency = Date.now() - q1Start;
    const q1Response = (await q1AiMsg.innerText()).trim();
    console.log(`[Q1 Response Time]: ${q1Latency} ms`);
    console.log(`[Q1 Actual Response]:\n${q1Response}\n`);

    // 6. Ask Question 2 (Run 1): "How many vehicles and pedestrians were detected?"
    console.log('\n--- EXECUTING QUESTION 2 (Run 1) ---');
    const q2Start = Date.now();
    await inputArea.fill('How many vehicles and pedestrians were detected?');
    await sendBtn.click();

    await page.waitForTimeout(2000);
    const q2AiMsg1 = page.locator('[data-sender="ai"], [data-testid="chat-bubble-ai"]').last();
    await expect(q2AiMsg1).toBeVisible({ timeout: 15000 });

    const q2Latency = Date.now() - q2Start;
    const q2Response1 = (await q2AiMsg1.innerText()).trim();
    console.log(`[Q2 Run 1 Response Time]: ${q2Latency} ms`);
    console.log(`[Q2 Run 1 Response]:\n${q2Response1}\n`);

    // 7. Ask Question 2 (Run 2): Consistency check
    console.log('\n--- EXECUTING QUESTION 2 (Run 2: Repeat) ---');
    await inputArea.fill('How many vehicles and pedestrians were detected?');
    await sendBtn.click();
    await page.waitForTimeout(2000);
    const q2AiMsg2 = page.locator('[data-sender="ai"], [data-testid="chat-bubble-ai"]').last();
    await expect(q2AiMsg2).toBeVisible({ timeout: 15000 });
    const q2Response2 = (await q2AiMsg2.innerText()).trim();
    console.log(`[Q2 Run 2 Response]:\n${q2Response2}\n`);

    // 8. Ask Question 2 (Run 3): After video playback steps/loops
    console.log('\n--- EXECUTING QUESTION 2 (Run 3: Repeat) ---');
    await inputArea.fill('How many vehicles and pedestrians were detected?');
    await sendBtn.click();
    await page.waitForTimeout(2000);
    const q2AiMsg3 = page.locator('[data-sender="ai"], [data-testid="chat-bubble-ai"]').last();
    await expect(q2AiMsg3).toBeVisible({ timeout: 15000 });
    const q2Response3 = (await q2AiMsg3.innerText()).trim();
    console.log(`[Q2 Run 3 Response]:\n${q2Response3}\n`);

    // Verify consistency: completed totals must be identical across runs
    expect(q2Response1).toContain('31 unique vehicles');
    expect(q2Response2).toContain('31 unique vehicles');
    expect(q2Response3).toContain('31 unique vehicles');

    // Take screenshot
    await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });
    console.log(`[Screenshot saved]: ${SCREENSHOT_PATH}`);

    console.log('\n[Frontend Console Errors]:', consoleErrors);
  });
});

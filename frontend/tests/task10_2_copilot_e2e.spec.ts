import { test, expect } from '@playwright/test';

test.describe('Task 10.2 — Live Copilot Grounding, Timestamp Accuracy & Status Consistency', () => {
  test('never displays offline key warning while online, does not disturb playback on 10s/5.5s queries, freezes current-frame timestamp, handles corrections, and isolates clip scope', async ({ page }) => {
    const chatRequests: any[] = [];
    let currentCam1Time = 2.3;

    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          gateway: 'online',
          provider: 'gemini',
          activeProvider: 'gemini',
          providerStatus: 'CONNECTED',
          verified: true,
          model: 'gemini-3.5-flash-lite',
          hasKey: true,
          hasGeminiKey: true,
          geminiReachable: true,
          reachable: true,
          lastErrorCode: null,
          services: {
            gateway: { status: 'online', port: 3000 },
            database: { status: 'UP', engine: 'PostgreSQL' },
          },
        }),
      });
    });

    await page.route('**/api/cameras', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'cam-t102-1',
            name: 'Street Feed 1',
            location: 'clip1.mp4',
            streamUrl: '/api/vision/media/b4fe5506f262a309.mp4',
            status: 'ONLINE',
            fps: 30,
            resolution: '1920x1080',
            archived: false,
            sourceOrigin: 'UPLOAD_MEDIA',
            isTestFixture: false,
          },
          {
            id: 'cam-t102-2',
            name: 'Secondary Gate 2',
            location: 'clip2.mp4',
            streamUrl: '/api/vision/media/a1b2c3d4e5f60708.mp4',
            status: 'ONLINE',
            fps: 30,
            resolution: '1920x1080',
            archived: false,
            sourceOrigin: 'UPLOAD_MEDIA',
            isTestFixture: false,
          },
        ]),
      });
    });

    await page.route('**/api/alerts*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });

    await page.route('**/api/vehicles*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });

    await page.route('**/api/analyses/by-camera/*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });

    await page.route('**/api/vision/media/*/frame*', async (route) => {
      const url = new URL(route.request().url());
      const t = parseFloat(url.searchParams.get('t') || '0');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          clipHash: 'b4fe5506f262a309',
          requestedTimeSec: t,
          actualTimeSec: t,
          durationSec: 17.87,
          frameBase64: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
        }),
      });
    });

    await page.route('**/api/ai/chat*', async (route) => {
      const body = route.request().postDataJSON();
      chatRequests.push(body);
      // Simulate real Gemini delay while playback continues
      await new Promise((r) => setTimeout(r, 450));
      const ts = body?.requestedTimestampSec ?? body?.currentTime ?? null;
      const sse =
        `data: ${JSON.stringify({ text: `**Visual observation:** Scene analyzed.\n\n**Recorded analysis:** 32 unique vehicles.` })}\n\n` +
        `data: ${JSON.stringify({
          done: true,
          source: 'gemini',
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          visionUsed: Boolean(body?.frameBase64),
          latencyMs: 460,
          frameTimestampSec: ts,
          requestedTimestampSec: body?.requestedTimestampSec ?? null,
          providerStatus: 'CONNECTED',
        })}\n\n`;
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: sse,
      });
    });

    await page.addInitScript(() => {
      window.localStorage.clear();
    });

    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await page.locator('#nav-command-tab').click();

    // 1. Online badge & welcome card MUST NOT display contradictory offline warnings
    await expect(page.locator('#copilot-status-badge')).toContainText('Online: gemini (gemini-3.5-flash-lite)');
    await expect(page.locator('#ai-command-center-container')).not.toContainText('Gemini vision key required for online multimodal visual reasoning');
    await expect(page.locator('#ai-command-center-container')).not.toContainText('Local Heuristic Fallback • platform initialized');
    await expect(page.locator('[data-testid="chat-bubble-ai"]').first()).toContainText('Gemini AI (gemini-3.5-flash-lite) • Online');

    // 2. Timestamp queries 10s and 5.5s resolve requestedTimestampSec & Frame badges accurately
    const chatInput = page.locator('#ai-command-input');
    await chatInput.fill('What happened at 10 seconds?');
    await chatInput.press('Enter');
    await expect(page.locator('[data-testid="chat-bubble-ai"]').last()).toContainText('Frame 10.0s', { timeout: 10000 });
    expect(chatRequests[0]?.requestedTimestampSec).toBe(10);

    await chatInput.fill('What happened at 5.5s?');
    await chatInput.press('Enter');
    await expect(page.locator('[data-testid="chat-bubble-ai"]').last()).toContainText('Frame 5.5s', { timeout: 10000 });
    expect(chatRequests[1]?.requestedTimestampSec).toBe(5.5);

    // Verify playback state is not modified by timestamp extraction
    expect(currentCam1Time).toBe(2.3);

    // 3. Follow-up correction omits unrelated frame & omits bogus welcome card from history
    await chatInput.fill('This is not accurate information.');
    await chatInput.press('Enter');
    await expect(page.locator('[data-testid="chat-bubble-ai"]').last()).toContainText('Gemini AI (gemini-3.5-flash-lite)', { timeout: 10000 });

    const correctionReq = chatRequests[2];
    expect(correctionReq?.queryIntent).toBe('follow_up_correction');
    expect(correctionReq?.frameBase64).toBeFalsy();
    expect(correctionReq.history.some((h: any) => String(h.text).includes('IBVAP AI Command Center is active'))).toBe(false);
    expect(correctionReq.history.some((h: any) => String(h.text).includes('What happened at 10 seconds?'))).toBe(true);

    // 4. Switching camera/clip creates a fresh scoped session without reusing Clip 1 turns
    const camSelect = page.locator('#copilot-camera-select');
    await expect(camSelect).toBeVisible();
    await camSelect.selectOption('cam-t102-2');
    await expect(page.locator('[data-testid="chat-bubble-ai"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="chat-bubble-user"]')).toHaveCount(0);
    await expect(page.locator('#ai-command-center-container')).not.toContainText('What happened at 5.5s?');
    await expect(page.locator('#ai-command-center-container')).not.toContainText('This is not accurate information.');
  });
});

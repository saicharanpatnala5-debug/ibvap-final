import { test, expect } from '@playwright/test';

test.describe('Task 10 — Gemini Key Config, Model Discovery & Copilot Status UI', () => {
  test('exercises NOT_CONFIGURED, INVALID_KEY, AQ. key save, model list, online latency/frame metadata, failed inference Retry, and remove-key offline fallback', async ({ page }) => {
    let serverConnected = false;
    let currentProviderStatus = 'NOT_CONFIGURED';
    let currentModel = 'gemini-3.8-flash';
    let lastErrorCode: string | null = 'NO_API_KEY';
    let lastErrorMessage: string | null = null;
    const setKeyBodies: any[] = [];
    const selectModelBodies: any[] = [];
    let forceChatQuotaFailure = false;

    await page.route('**/api/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          gateway: 'online',
          provider: 'gemini',
          activeProvider: serverConnected ? 'gemini' : 'offline',
          providerStatus: currentProviderStatus,
          verified: serverConnected,
          model: currentModel,
          hasKey: serverConnected || currentProviderStatus !== 'NOT_CONFIGURED',
          hasGeminiKey: serverConnected || currentProviderStatus !== 'NOT_CONFIGURED',
          geminiReachable: serverConnected,
          reachable: serverConnected,
          lastErrorCode,
          lastErrorMessage,
          services: {
            gateway: { status: 'online', port: 3000 },
            database: { status: 'UP', engine: 'PostgreSQL' },
          },
        }),
      });
    });

    await page.route('**/api/ai/models*', async (route) => {
      if (!serverConnected) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            activeProvider: 'offline',
            activeModel: null,
            configured: false,
            verified: false,
            providerStatus: currentProviderStatus,
            availableModels: [],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          activeProvider: 'gemini',
          activeModel: currentModel,
          configured: true,
          verified: true,
          providerStatus: 'CONNECTED',
          availableModels: [
            { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash (Recommended)', displayName: 'Gemini 3.8 Flash', vision: true, recommended: true },
            { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', displayName: 'Gemini 3.5 Flash-Lite', vision: true, recommended: false },
          ],
        }),
      });
    });

    await page.route('**/api/ai/set-key', async (route) => {
      const body = route.request().postDataJSON();
      setKeyBodies.push(body);
      const key = String(body?.apiKey || '');

      if (key === 'stall-then-cancel-key') {
        await new Promise((resolve) => setTimeout(resolve, 6000));
        await route.fulfill({
          status: 504,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            error: 'TIMEOUT',
            providerStatus: 'TIMEOUT',
            savedToDisk: false,
            message: 'Gemini verification timed out after 25s.',
          }),
        });
        return;
      }

      if (key === 'timeout-trigger-key') {
        serverConnected = false;
        currentProviderStatus = 'TIMEOUT';
        lastErrorCode = 'TIMEOUT';
        lastErrorMessage = 'Gemini verification timed out after 25s.';
        await route.fulfill({
          status: 504,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            error: 'TIMEOUT',
            providerStatus: 'TIMEOUT',
            savedToDisk: false,
            message: lastErrorMessage,
          }),
        });
        return;
      }

      if (key === 'bad-invalid-key') {
        serverConnected = false;
        currentProviderStatus = 'INVALID_KEY';
        lastErrorCode = 'INVALID_KEY';
        lastErrorMessage = 'Gemini API key rejected: API key not valid.';
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            error: 'INVALID_KEY',
            providerStatus: 'INVALID_KEY',
            savedToDisk: false,
            message: lastErrorMessage,
          }),
        });
        return;
      }

      serverConnected = true;
      currentProviderStatus = 'CONNECTED';
      currentModel = body?.model || 'gemini-3.8-flash';
      lastErrorCode = null;
      lastErrorMessage = null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          provider: 'gemini',
          providerStatus: 'CONNECTED',
          verified: true,
          model: currentModel,
          latencyMs: 142,
          savedToDisk: false,
          inMemoryOnly: true,
          availableModels: [
            { id: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportsGenerateContent: true, supportsImageInput: true, recommended: true },
            { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', supportsGenerateContent: true, supportsImageInput: true, recommended: false },
          ],
          message: 'gemini API key verified in memory.',
        }),
      });
    });

    await page.route('**/api/ai/select-model', async (route) => {
      const body = route.request().postDataJSON();
      selectModelBodies.push(body);
      currentModel = body?.model || 'gemini-3.8-flash';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          provider: 'gemini',
          providerStatus: 'CONNECTED',
          model: currentModel,
          latencyMs: 95,
        }),
      });
    });

    await page.route('**/api/ai/remove-key', async (route) => {
      serverConnected = false;
      currentProviderStatus = 'NOT_CONFIGURED';
      currentModel = 'gemini-3.8-flash';
      lastErrorCode = 'NO_API_KEY';
      lastErrorMessage = null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, providerStatus: 'NOT_CONFIGURED' }),
      });
    });

    await page.route('**/api/ai/chat*', async (route) => {
      if (!serverConnected) {
        const sse = `data: ${JSON.stringify({
          text: 'Offline Telemetry Fallback: 0 confirmed vehicles active.',
          done: true,
          source: 'fallback',
          reason: 'NO_API_KEY',
          providerStatus: 'NOT_CONFIGURED',
        })}\n\n`;
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: sse,
        });
        return;
      }

      if (forceChatQuotaFailure) {
        const sse = `data: ${JSON.stringify({
          text: 'Offline fallback after online error.',
          done: true,
          source: 'fallback',
          reason: 'QUOTA_EXHAUSTED',
          failureCategory: 'QUOTA_EXCEEDED',
          errorMessage: 'Gemini quota exceeded (429 RESOURCE_EXHAUSTED).',
          providerStatus: 'QUOTA_EXCEEDED',
          latencyMs: 88,
        })}\n\n`;
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: sse,
        });
        return;
      }

      const sse =
        `data: ${JSON.stringify({ text: 'At Frame 10.6s, I directly observe two vehicles in view.' })}\n\n` +
        `data: ${JSON.stringify({
          done: true,
          source: 'gemini',
          provider: 'gemini',
          model: currentModel,
          visionUsed: true,
          latencyMs: 312,
          frameTimestampSec: 10.6,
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
      window.sessionStorage.clear();
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.locator('#nav-command-tab').click();

    // 1. Initial offline state is clear & never shows Gateway Down
    const badge = page.locator('#copilot-status-badge');
    await expect(badge).toContainText('Offline mode: No API Key');

    // 2. Open modal & verify masked input + show/hide toggle + no disk remember checkbox
    await badge.click();
    const modal = page.locator('#gemini-key-modal');
    await expect(modal).toBeVisible();
    await expect(page.locator('#remember-key-checkbox')).toHaveCount(0);

    const keyInput = page.locator('#gemini-api-key-input');
    await expect(keyInput).toHaveAttribute('type', 'password');
    await page.locator('[data-testid="toggle-key-visibility-btn"]').click();
    await expect(keyInput).toHaveAttribute('type', 'text');

    // 3. Invalid key surfaces explicit INVALID_KEY error inside modal & badge
    await keyInput.fill('bad-invalid-key');
    await page.locator('#save-gemini-key-btn').click();
    await expect(page.locator('#key-error-message')).toContainText('API key not valid');
    await expect(badge).toContainText('Offline mode: Invalid API Key');

    // 3b. Stalled request can be cancelled immediately via Cancel Verification without getting stuck
    await keyInput.fill('stall-then-cancel-key');
    await page.locator('#save-gemini-key-btn').click();
    await expect(page.locator('#save-gemini-key-btn')).toContainText('Verifying...');
    await expect(page.locator('#cancel-gemini-key-btn')).toContainText('Cancel Verification');
    await page.locator('#cancel-gemini-key-btn').click();
    await expect(modal).toBeHidden();

    // Reopen modal and confirm Save & Connect is responsive (never stuck on Verifying...) and handles 504 TIMEOUT
    await badge.click();
    await expect(modal).toBeVisible();
    await expect(page.locator('#save-gemini-key-btn')).toContainText('Save & Connect');
    await keyInput.fill('timeout-trigger-key');
    await page.locator('#save-gemini-key-btn').click();
    await expect(page.locator('#key-error-message')).toContainText('timed out');
    await expect(page.locator('#save-gemini-key-btn')).toContainText('Save & Connect');
    await expect(badge).toContainText('Offline mode: Verification Timed Out');

    // 4. Valid AQ. key with surrounding whitespace connects cleanly & closes modal
    await keyInput.fill('   AQ.ValidUserAuthorizationKey_123456   ');
    await page.locator('#save-gemini-key-btn').click();
    await expect(modal).toBeHidden();
    await expect(badge).toContainText('Online: gemini (gemini-3.8-flash)');
    expect(setKeyBodies[setKeyBodies.length - 1]?.apiKey).toBe('AQ.ValidUserAuthorizationKey_123456');

    // 5. Online chat displays model, Online status, latencyMs, and Frame timestamp
    const chatInput = page.locator('input[placeholder*="Ask"], textarea[placeholder*="Ask"]').first();
    await chatInput.fill('Inspect the active frame');
    await chatInput.press('Enter');
    const firstAiBubble = page.locator('[data-testid="chat-bubble-ai"]').last();
    await expect(firstAiBubble).toContainText('Gemini AI (gemini-3.8-flash)');
    await expect(firstAiBubble).toContainText('312ms');
    await expect(firstAiBubble).toContainText('Frame 10.6s');

    // 6. Online failure shows QUOTA_EXCEEDED + Retry button; clicking Retry recovers
    forceChatQuotaFailure = true;
    await chatInput.fill('Describe risk factors');
    await chatInput.press('Enter');
    const failedBubble = page.locator('[data-testid="chat-bubble-ai"]').last();
    await expect(failedBubble).toContainText('QUOTA_EXCEEDED');
    const retryBtn = failedBubble.locator('[data-testid="copilot-message-retry-btn"]');
    await expect(retryBtn).toBeVisible();

    forceChatQuotaFailure = false;
    await retryBtn.click();
    const retriedBubble = page.locator('[data-testid="chat-bubble-ai"]').last();
    await expect(retriedBubble).toContainText('Gemini AI (gemini-3.8-flash)');

    // 7. Re-open modal -> switch discovered model -> remove key -> offline restored
    await badge.click();
    await expect(modal).toBeVisible();
    const modelSelect = page.locator('#gemini-model-select');
    await expect(modelSelect).toBeVisible();
    await modelSelect.selectOption('gemini-3.5-flash-lite');
    expect(selectModelBodies.length).toBeGreaterThanOrEqual(1);
    expect(selectModelBodies[0].model).toBe('gemini-3.5-flash-lite');

    await page.locator('#remove-gemini-key-btn').click();
    await expect(modal).toBeHidden();
    await expect(badge).toContainText('Offline mode: No API Key');
  });
});

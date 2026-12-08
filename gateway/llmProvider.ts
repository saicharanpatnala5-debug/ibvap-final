import { GoogleGenAI } from '@google/genai';

export type LLMProviderType = 'gemini' | 'openai_compatible' | 'anthropic';

export interface LLMConfig {
  provider: LLMProviderType;
  apiKey: string;
  baseUrl?: string;
  model: string;
  supportsVision: boolean;
}

export interface ChatHistoryMessage {
  sender: 'user' | 'assistant' | 'model';
  text: string;
}

export interface ChatImageInput {
  dataBase64: string; // bare base64 without data URI prefix
  mimeType: string;
  caption?: string;
}

export interface UnifiedChatOptions {
  message?: string;
  history?: ChatHistoryMessage[];
  systemInstruction?: string;
  images?: ChatImageInput[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface UnifiedChatResult {
  text: string;
  provider: LLMProviderType;
  model: string;
  source: string;
  visionUsed: boolean;
  timestamp: number;
  latencyMs?: number;
}

export interface StreamCallbacks {
  onChunk: (text: string) => void;
  onDone: (result: {
    provider: LLMProviderType;
    model: string;
    source: string;
    visionUsed: boolean;
    latencyMs?: number;
  }) => void;
  onError: (error: Error, fallbackNeeded: boolean) => void;
}

export type ProviderStatusState =
  | 'NOT_CONFIGURED'
  | 'CONFIGURING'
  | 'CONNECTED'
  | 'INVALID_KEY'
  | 'QUOTA_EXCEEDED'
  | 'NETWORK_ERROR'
  | 'MODEL_UNAVAILABLE'
  | 'INFERENCE_FAILED'
  | 'TIMEOUT';

export const GEMINI_DISCOVERY_TIMEOUT_MS = 10_000;
export const GEMINI_PROBE_TIMEOUT_MS = 10_000;
export const GEMINI_TOTAL_VERIFY_TIMEOUT_MS = 25_000;

export interface DiscoveredGeminiModel {
  id: string;
  displayName: string;
  supportsGenerateContent: boolean;
  supportsImageInput: boolean;
  recommended: boolean;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedActions?: string[];
}

export const GEMINI_PREFERRED_MODEL_ORDER = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
] as const;

// Model defaults per provider
export const DEFAULT_MODELS: Record<LLMProviderType, string> = {
  gemini: 'gemini-3.8-flash',
  openai_compatible: 'gpt-4o',
  anthropic: 'claude-3-5-sonnet-20241022',
};

export function redactSecrets(input: unknown): string {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof Error
        ? input.message
        : String(input ?? '');
  return raw
    .replace(/AQ\.[A-Za-z0-9._-]{6,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/AIza[A-Za-z0-9_-]{8,}/g, '[REDACTED_API_KEY]')
    .replace(/sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED_API_KEY]')
    .replace(/(x-goog-api-key\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)([^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+@)/g, '$1***:***@')
    .replace(/([?&]key=)([^&\s]+)/gi, '$1[REDACTED]');
}

export function classifyGeminiError(
  err: unknown,
  providerLabel: string = 'Gemini'
): {
  status: Exclude<ProviderStatusState, 'NOT_CONFIGURED' | 'CONFIGURING' | 'CONNECTED'>;
  code: string;
  message: string;
} {
  const anyErr = err as {
    name?: string;
    status?: number;
    code?: string | number;
    message?: string;
    cause?: { code?: string; message?: string };
  };
  const httpStatus = typeof anyErr?.status === 'number' ? anyErr.status : undefined;
  const errCode = String(anyErr?.code || anyErr?.cause?.code || '').toUpperCase();
  const rawMsg = redactSecrets(
    [anyErr?.message, anyErr?.cause?.message].filter(Boolean).join(' ') || String(err ?? `Unknown ${providerLabel} error`)
  );
  const lower = rawMsg.toLowerCase();

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    errCode === 'UNAUTHENTICATED' ||
    errCode === 'PERMISSION_DENIED' ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('key expired') ||
    lower.includes('reported as leaked') ||
    lower.includes('permission denied') ||
    lower.includes('unauthenticated') ||
    lower.includes('access denied')
  ) {
    return {
      status: 'INVALID_KEY',
      code: 'INVALID_KEY',
      message: `${providerLabel} API key rejected: ${rawMsg}`,
    };
  }

  if (
    httpStatus === 429 ||
    errCode === 'RESOURCE_EXHAUSTED' ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return {
      status: 'QUOTA_EXCEEDED',
      code: 'QUOTA_EXHAUSTED',
      message: `${providerLabel} quota or rate limit exceeded: ${rawMsg}`,
    };
  }

  if (
    anyErr?.name === 'AbortError' ||
    anyErr?.name === 'TimeoutError' ||
    errCode === 'ETIMEDOUT' ||
    errCode === 'ABORT_ERR' ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('cancel')
  ) {
    return {
      status: 'TIMEOUT',
      code: 'TIMEOUT',
      message: `${providerLabel} request timed out: ${rawMsg}`,
    };
  }

  if (
    errCode === 'ENOTFOUND' ||
    errCode === 'ECONNREFUSED' ||
    errCode === 'ECONNRESET' ||
    errCode === 'EAI_AGAIN' ||
    errCode === 'FETCH_FAILED' ||
    lower.includes('fetch failed') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('network') ||
    lower.includes('socket hang up')
  ) {
    return {
      status: 'NETWORK_ERROR',
      code: 'NETWORK_ERROR',
      message: `Network error reaching ${providerLabel} API: ${rawMsg}`,
    };
  }

  if (
    httpStatus === 404 ||
    errCode === 'NOT_FOUND' ||
    lower.includes('not_found') ||
    lower.includes('model not found') ||
    lower.includes('is not found for api version') ||
    lower.includes('not supported for generatecontent') ||
    lower.includes('unsupported model') ||
    lower.includes('no compatible gemini') ||
    lower.includes('deprecated') ||
    lower.includes('retired')
  ) {
    return {
      status: 'MODEL_UNAVAILABLE',
      code: 'MODEL_UNAVAILABLE',
      message: `Compatible ${providerLabel} model unavailable: ${rawMsg}`,
    };
  }

  return {
    status: 'INFERENCE_FAILED',
    code: 'INFERENCE_FAILED',
    message: `${providerLabel} inference failed: ${rawMsg}`,
  };
}

export function isRetiredOrSpecializedGeminiModel(modelId: string): boolean {
  const id = modelId.replace(/^models\//, '').toLowerCase();
  return (
    id.startsWith('gemini-1.') ||
    id.startsWith('gemini-2.0') ||
    id.startsWith('gemini-2.5') ||
    id.includes('bison') ||
    id.includes('gecko') ||
    id.includes('embedding') ||
    id.includes('aqa') ||
    id.includes('imagen') ||
    id.includes('veo') ||
    id.includes('lyria') ||
    id.includes('-tts') ||
    id.includes('nano-banana') ||
    id.includes('omni') ||
    id.includes('transcribe') ||
    id.includes('-image') ||
    id.includes('image-') ||
    id.includes('-live') ||
    id.includes('native-audio') ||
    id.includes('robotics') ||
    id.includes('computer-use')
  );
}

export function scoreGeminiModel(modelId: string): number {
  const id = modelId.replace(/^models\//, '').toLowerCase();
  const preferredIdx = (GEMINI_PREFERRED_MODEL_ORDER as readonly string[]).indexOf(id);
  if (preferredIdx !== -1) {
    return 1000 - preferredIdx * 10;
  }
  for (let i = 0; i < GEMINI_PREFERRED_MODEL_ORDER.length; i++) {
    if (id.startsWith(GEMINI_PREFERRED_MODEL_ORDER[i])) {
      return 900 - i * 10;
    }
  }
  if (id.includes('flash-lite')) return 600;
  if (id.includes('flash')) return 500;
  if (id.includes('pro')) return 300;
  return 100;
}

export function createGeminiClient(apiKey: string, baseUrl?: string, timeoutMs?: number): GoogleGenAI {
  const cleanedBase = baseUrl?.trim();
  const httpOptions: Record<string, unknown> = {};
  if (cleanedBase) httpOptions.baseUrl = cleanedBase;
  if (typeof timeoutMs === 'number' && timeoutMs > 0) httpOptions.timeout = timeoutMs;
  return new GoogleGenAI({
    vertexai: false,
    apiKey,
    ...(Object.keys(httpOptions).length > 0 ? { httpOptions: httpOptions as any } : {}),
  });
}

function createLinkedTimeoutSignal(timeoutMs: number, parentSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const ac = new AbortController();
  let timedOut = false;
  const normalizeParentReason = () => {
    const r = parentSignal?.reason;
    if (r instanceof Error && (r.name === 'AbortError' || r.name === 'TimeoutError')) return r;
    const e = new Error(r instanceof Error ? r.message : String(r ?? 'Request cancelled'));
    e.name = 'AbortError';
    return e;
  };
  const onParentAbort = () => {
    ac.abort(normalizeParentReason());
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      ac.abort(normalizeParentReason());
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`Operation timed out after ${timeoutMs}ms`);
    err.name = 'TimeoutError';
    ac.abort(err);
  }, timeoutMs);

  return {
    signal: ac.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function runWithAbortableTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  const linked = createLinkedTimeoutSignal(timeoutMs, parentSignal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      linked.cleanup();
      const reason = linked.signal.reason;
      if (reason instanceof Error) {
        reject(reason);
      } else if (linked.didTimeout()) {
        const err = new Error(`Operation timed out after ${timeoutMs}ms`);
        err.name = 'TimeoutError';
        reject(err);
      } else {
        const err = new Error('Operation aborted');
        err.name = 'AbortError';
        reject(err);
      }
    };

    if (linked.signal.aborted) {
      onAbort();
      return;
    }

    linked.signal.addEventListener('abort', onAbort, { once: true });

    operation(linked.signal)
      .then((res) => {
        linked.cleanup();
        linked.signal.removeEventListener('abort', onAbort);
        resolve(res);
      })
      .catch((err) => {
        linked.cleanup();
        linked.signal.removeEventListener('abort', onAbort);
        reject(err);
      });
  });
}

export async function discoverGeminiModels(
  apiKey: string,
  baseUrl?: string,
  options?: { timeoutMs?: number; abortSignal?: AbortSignal }
): Promise<{
  models: DiscoveredGeminiModel[];
  errorStatus?: Exclude<ProviderStatusState, 'NOT_CONFIGURED' | 'CONFIGURING' | 'CONNECTED'>;
  errorCode?: string;
  errorMessage?: string;
  rawCount: number;
}> {
  const timeoutMs = Math.max(100, options?.timeoutMs ?? GEMINI_DISCOVERY_TIMEOUT_MS);
  const client = createGeminiClient(apiKey, baseUrl, timeoutMs);
  const rawModels: any[] = [];
  const startMs = Date.now();
  try {
    await runWithAbortableTimeout(
      async (signal) => {
        const pager: any = await client.models.list({
          config: {
            pageSize: 100,
            abortSignal: signal,
            httpOptions: {
              ...(baseUrl?.trim() ? { baseUrl: baseUrl.trim() } : {}),
              timeout: timeoutMs,
            },
          },
        });
        if (pager && typeof pager[Symbol.asyncIterator] === 'function') {
          for await (const m of pager) {
            if (signal.aborted) break;
            rawModels.push(m);
            if (rawModels.length >= 250) break;
          }
        } else if (Array.isArray(pager?.page)) {
          rawModels.push(...pager.page);
        } else if (Array.isArray(pager?.models)) {
          rawModels.push(...pager.models);
        } else if (Array.isArray(pager)) {
          rawModels.push(...pager);
        }
      },
      timeoutMs,
      options?.abortSignal
    );
  } catch (err: any) {
    const classified = classifyGeminiError(err);
    console.warn(`[IBVAP Gemini] Model discovery failed (${Date.now() - startMs}ms) [${classified.status}]: ${classified.message}`);
    return {
      models: [],
      errorStatus: classified.status,
      errorCode: classified.code,
      errorMessage: classified.message,
      rawCount: 0,
    };
  }

  const compatible: DiscoveredGeminiModel[] = [];
  const seen = new Set<string>();
  for (const m of rawModels) {
    const rawName = String(m?.name || '');
    if (!rawName) continue;
    const id = rawName.replace(/^models\//, '');
    if (seen.has(id)) continue;
    seen.add(id);

    const actions: string[] | undefined = Array.isArray(m?.supportedActions)
      ? m.supportedActions
      : Array.isArray(m?.supportedGenerationMethods)
        ? m.supportedGenerationMethods
        : undefined;
    const supportsGenerateContent = actions ? actions.includes('generateContent') : true;
    if (!supportsGenerateContent) continue;
    if (isRetiredOrSpecializedGeminiModel(id)) continue;

    compatible.push({
      id,
      displayName: String(m?.displayName || id),
      supportsGenerateContent: true,
      supportsImageInput: !id.toLowerCase().includes('text-only'),
      recommended: false,
      ...(typeof m?.inputTokenLimit === 'number' ? { inputTokenLimit: m.inputTokenLimit } : {}),
      ...(typeof m?.outputTokenLimit === 'number' ? { outputTokenLimit: m.outputTokenLimit } : {}),
      ...(actions ? { supportedActions: actions } : {}),
    });
  }

  compatible.sort((a, b) => scoreGeminiModel(b.id) - scoreGeminiModel(a.id) || a.id.localeCompare(b.id));
  if (compatible.length > 0) {
    compatible[0].recommended = true;
  } else {
    return {
      models: [],
      errorStatus: 'MODEL_UNAVAILABLE',
      errorCode: 'MODEL_UNAVAILABLE',
      errorMessage: 'No compatible Gemini generateContent + image model was returned by the provider for this API key.',
      rawCount: rawModels.length,
    };
  }

  return {
    models: compatible,
    rawCount: rawModels.length,
  };
}

// Base URL defaults
export const DEFAULT_BASE_URLS: Record<LLMProviderType, string> = {
  gemini: 'https://generativelanguage.googleapis.com',
  openai_compatible: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
};

/**
 * Heuristic to detect if an LLM model supports vision/image inputs
 */
export function modelSupportsVision(provider: LLMProviderType, model: string): boolean {
  if (provider === 'gemini') {
    // All current and recent Gemini models support multimodal inputs
    return true;
  }

  const m = model.toLowerCase();
  if (provider === 'openai_compatible') {
    // Models known to be strictly text-only
    if (
      m.includes('gpt-3.5') ||
      m.includes('o1-mini') ||
      m.includes('o1-preview') ||
      m.includes('instruct') ||
      m.includes('deepseek-r1') ||
      m.includes('deepseek-v3') ||
      m.includes('text-embedding')
    ) {
      return false;
    }

    // OpenAI models: gpt-4o, gpt-4o-mini, gpt-4-turbo, gpt-4-vision
    // Open-source / hosted: vl (vision language), pixtral, qwen-vl, minicpm, vision
    if (
      m.includes('4o') ||
      m.includes('vision') ||
      m.includes('-vl') ||
      m.includes('vl-') ||
      m.includes('pixtral') ||
      m.includes('gpt-4-turbo') ||
      m.includes('gemini') ||
      m.includes('claude') ||
      m.includes('llava')
    ) {
      return true;
    }
    return true; // default optimistic for modern endpoints
  }

  if (provider === 'anthropic') {
    // Claude 3 and 3.5 models support vision
    return m.includes('claude-3') || m.includes('claude-3-5') || m.includes('claude-sonnet') || m.includes('claude-opus');
  }

  return false;
}

/**
 * Standardize and clean API key
 */
export function cleanKey(key: string | undefined | null): string | null {
  if (!key) return null;
  let cleaned = key.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned.length > 5 ? cleaned : null;
}

/**
 * Probe a provider with dynamic model discovery (Gemini) + a minimal 1-token inference call
 * to verify credentials and real generation connectivity.
 */
export async function probeProvider(
  provider: LLMProviderType,
  apiKey: string,
  model?: string,
  baseUrl?: string,
  options?: {
    discoveryTimeoutMs?: number;
    probeTimeoutMs?: number;
    totalTimeoutMs?: number;
    abortSignal?: AbortSignal;
  }
): Promise<{
  success: boolean;
  model: string;
  availableModels?: DiscoveredGeminiModel[];
  status?: ProviderStatusState;
  error?: string;
  errorCode?: string;
  latencyMs?: number;
}> {
  const requestedModel = model?.trim();
  const chosenModel =
    requestedModel && (provider !== 'gemini' || !isRetiredOrSpecializedGeminiModel(requestedModel))
      ? requestedModel
      : DEFAULT_MODELS[provider];
  const url = baseUrl?.trim() || DEFAULT_BASE_URLS[provider];
  const discoveryTimeoutMs = Math.max(100, options?.discoveryTimeoutMs ?? GEMINI_DISCOVERY_TIMEOUT_MS);
  const probeTimeoutMs = Math.max(100, options?.probeTimeoutMs ?? GEMINI_PROBE_TIMEOUT_MS);
  const totalTimeoutMs = Math.max(200, options?.totalTimeoutMs ?? GEMINI_TOTAL_VERIFY_TIMEOUT_MS);
  const overallDeadline = Date.now() + totalTimeoutMs;

  try {
    if (provider === 'gemini') {
      const discoveryStart = Date.now();
      const discovery = await discoverGeminiModels(apiKey, baseUrl, {
        timeoutMs: Math.min(discoveryTimeoutMs, Math.max(100, overallDeadline - Date.now())),
        abortSignal: options?.abortSignal,
      });
      const discoveryMs = Date.now() - discoveryStart;

      if (discovery.errorStatus) {
        return {
          success: false,
          model: chosenModel,
          availableModels: [],
          status: discovery.errorStatus,
          errorCode: discovery.errorCode,
          error: discovery.errorMessage,
          latencyMs: discoveryMs,
        };
      }

      const discoveredIds = discovery.models.map((m) => m.id);
      let candidates: string[];
      if (requestedModel && !isRetiredOrSpecializedGeminiModel(requestedModel)) {
        if (discoveredIds.includes(requestedModel)) {
          candidates = [requestedModel, ...discoveredIds.filter((id) => id !== requestedModel).slice(0, 2)];
        } else {
          return {
            success: false,
            model: requestedModel,
            availableModels: discovery.models,
            status: 'MODEL_UNAVAILABLE',
            errorCode: 'MODEL_UNAVAILABLE',
            error: `Requested Gemini model '${requestedModel}' is not available for this API key.`,
            latencyMs: discoveryMs,
          };
        }
      } else {
        candidates = discoveredIds.slice(0, 3);
      }

      let lastClassified: {
        status: Exclude<ProviderStatusState, 'NOT_CONFIGURED' | 'CONFIGURING' | 'CONNECTED'>;
        code: string;
        message: string;
      } = {
        status: 'INFERENCE_FAILED',
        code: 'INFERENCE_FAILED',
        message: 'Empty probe response from Gemini.',
      };

      for (const cand of candidates) {
        if (options?.abortSignal?.aborted) {
          return {
            success: false,
            model: cand,
            availableModels: discovery.models,
            status: 'TIMEOUT',
            errorCode: 'CANCELLED',
            error: 'Gemini verification cancelled before completion.',
          };
        }

        const remainingMs = overallDeadline - Date.now();
        if (remainingMs <= 150) {
          return {
            success: false,
            model: cand,
            availableModels: discovery.models,
            status: 'TIMEOUT',
            errorCode: 'TIMEOUT',
            error: `Gemini verification timed out after ${Math.round(totalTimeoutMs / 1000)}s.`,
          };
        }

        const attemptTimeoutMs = Math.min(probeTimeoutMs, remainingMs);
        const client = createGeminiClient(apiKey, baseUrl, attemptTimeoutMs);
        const startMs = Date.now();
        try {
          const probe = await runWithAbortableTimeout(
            (signal) =>
              client.models.generateContent({
                model: cand,
                contents: 'ping',
                config: {
                  maxOutputTokens: 1,
                  abortSignal: signal,
                  httpOptions: {
                    ...(baseUrl?.trim() ? { baseUrl: baseUrl.trim() } : {}),
                    timeout: attemptTimeoutMs,
                  },
                },
              }),
            attemptTimeoutMs,
            options?.abortSignal
          );
          const latencyMs = Math.max(1, Date.now() - startMs);
          if (probe) {
            return {
              success: true,
              model: cand,
              availableModels: discovery.models,
              status: 'CONNECTED',
              latencyMs,
            };
          }
        } catch (candErr: any) {
          lastClassified = classifyGeminiError(candErr);
          const candElapsed = Date.now() - startMs;
          console.warn(`[IBVAP Gemini] Verification probe model=${cand} failed (${candElapsed}ms) [${lastClassified.status}]: ${lastClassified.message}`);
          if (
            lastClassified.status === 'INVALID_KEY' ||
            lastClassified.status === 'QUOTA_EXCEEDED' ||
            lastClassified.status === 'NETWORK_ERROR'
          ) {
            return {
              success: false,
              model: cand,
              availableModels: discovery.models,
              status: lastClassified.status,
              errorCode: lastClassified.code,
              error: lastClassified.message,
              latencyMs: candElapsed,
            };
          }
          // On TIMEOUT or MODEL_UNAVAILABLE for candidate #1 (e.g. a stalled/throttled model),
          // continue to next compatible flash candidate if total budget still remains.
        }
      }

      return {
        success: false,
        model: candidates[0] || chosenModel,
        availableModels: discovery.models,
        status: lastClassified.status,
        errorCode: lastClassified.code,
        error: lastClassified.message,
      };
    }

    if (provider === 'openai_compatible') {
      const targetUrl = `${url.replace(/\/+$/, '')}/chat/completions`;
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: chosenModel,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          success: false,
          model: chosenModel,
          error: `HTTP ${res.status}: ${errText.slice(0, 200)}`,
        };
      }
      return { success: true, model: chosenModel };
    }

    if (provider === 'anthropic') {
      const targetUrl = `${url.replace(/\/+$/, '')}/messages`;
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: chosenModel,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          success: false,
          model: chosenModel,
          error: `HTTP ${res.status}: ${errText.slice(0, 200)}`,
        };
      }
      return { success: true, model: chosenModel };
    }

    return { success: false, model: chosenModel, error: `Unsupported provider: ${provider}` };
  } catch (err: any) {
    const classified = classifyGeminiError(err, provider);
    return {
      success: false,
      model: chosenModel,
      status: classified.status,
      errorCode: classified.code,
      error: classified.message,
    };
  }
}

/**
 * Execute non-streaming call to OpenAI-Compatible provider
 */
async function callOpenAICompatible(
  config: LLMConfig,
  options: UnifiedChatOptions
): Promise<UnifiedChatResult> {
  const targetUrl = `${(config.baseUrl || DEFAULT_BASE_URLS.openai_compatible).replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = options.timeoutMs || 20000;
  const supportsVision = config.supportsVision && options.images && options.images.length > 0;

  const messages: any[] = [];
  if (options.systemInstruction) {
    messages.push({ role: 'system', content: options.systemInstruction });
  }

  if (options.history && options.history.length > 0) {
    for (const h of options.history.slice(-10)) {
      messages.push({
        role: h.sender === 'user' ? 'user' : 'assistant',
        content: h.text,
      });
    }
  }

  // Construct user turn
  let visionUsed = false;
  if (supportsVision) {
    visionUsed = true;
    const contentParts: any[] = [];
    for (const img of options.images!) {
      contentParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mimeType};base64,${img.dataBase64}`,
        },
      });
      if (img.caption) {
        contentParts.push({ type: 'text', text: img.caption });
      }
    }
    contentParts.push({
      type: 'text',
      text: options.message || 'Please analyze this surveillance scene.',
    });
    messages.push({ role: 'user', content: contentParts });
  } else {
    let textContent = options.message || 'Please analyze this surveillance scene.';
    if (options.images && options.images.length > 0 && !config.supportsVision) {
      textContent = `[Note: model cannot see the video - analyzing telemetry only]\n\n${textContent}`;
    }
    messages.push({ role: 'user', content: textContent });
  }

  async function executeFetch(msgs: any[]): Promise<Response> {
    return await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: msgs,
        temperature: options.temperature ?? 0.3,
        max_tokens: options.maxTokens ?? 1024,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  let res = await executeFetch(messages);

  // If failed with 400 and images were attached, fall back to text-only with label
  if (!res.ok && visionUsed && res.status === 400) {
    const errText = await res.text().catch(() => '');
    const isImageError = /image|vision|unsupported|content/i.test(errText);
    if (isImageError) {
      console.warn(`[IBVAP LLM] Provider ${config.provider} rejected image payload (HTTP 400). Retrying with text-only telemetry fallback.`);
      const textOnlyMessages = messages.map((m) => {
        if (Array.isArray(m.content)) {
          const textPart = m.content.find((p: any) => p.type === 'text')?.text || '';
          return {
            role: m.role,
            content: `[Note: model cannot see the video - analyzing telemetry only]\n\n${textPart}`,
          };
        }
        return m;
      });
      visionUsed = false;
      res = await executeFetch(textOnlyMessages);
    }
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`OpenAI-compatible call failed (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  const replyText = data?.choices?.[0]?.message?.content?.trim() || '';
  if (!replyText) {
    throw new Error('EMPTY_RESPONSE');
  }

  return {
    text: replyText,
    provider: config.provider,
    model: config.model,
    source: config.provider,
    visionUsed,
    timestamp: Date.now(),
  };
}

/**
 * Execute streaming call to OpenAI-Compatible provider
 */
async function streamOpenAICompatible(
  config: LLMConfig,
  options: UnifiedChatOptions,
  callbacks: StreamCallbacks
): Promise<void> {
  const targetUrl = `${(config.baseUrl || DEFAULT_BASE_URLS.openai_compatible).replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = options.timeoutMs || 25000;
  const supportsVision = config.supportsVision && options.images && options.images.length > 0;

  const messages: any[] = [];
  if (options.systemInstruction) {
    messages.push({ role: 'system', content: options.systemInstruction });
  }

  if (options.history && options.history.length > 0) {
    for (const h of options.history.slice(-10)) {
      messages.push({
        role: h.sender === 'user' ? 'user' : 'assistant',
        content: h.text,
      });
    }
  }

  let visionUsed = false;
  if (supportsVision) {
    visionUsed = true;
    const contentParts: any[] = [];
    for (const img of options.images!) {
      contentParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${img.mimeType};base64,${img.dataBase64}`,
        },
      });
      if (img.caption) {
        contentParts.push({ type: 'text', text: img.caption });
      }
    }
    contentParts.push({
      type: 'text',
      text: options.message || 'Please analyze this surveillance scene.',
    });
    messages.push({ role: 'user', content: contentParts });
  } else {
    let textContent = options.message || 'Please analyze this surveillance scene.';
    if (options.images && options.images.length > 0 && !config.supportsVision) {
      textContent = `[Note: model cannot see the video - analyzing telemetry only]\n\n${textContent}`;
    }
    messages.push({ role: 'user', content: textContent });
  }

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: options.temperature ?? 0.3,
      max_tokens: options.maxTokens ?? 1024,
      stream: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`OpenAI-compatible stream failed (${res.status}): ${errBody.slice(0, 300)}`);
  }

  if (!res.body) {
    throw new Error('NO_STREAM_BODY');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue;
        if (trimmed === 'data: [DONE]') {
          callbacks.onDone({
            provider: config.provider,
            model: config.model,
            source: config.provider,
            visionUsed,
          });
          return;
        }
        if (trimmed.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(trimmed.slice(6));
            const delta = parsed?.choices?.[0]?.delta?.content;
            if (delta) {
              callbacks.onChunk(delta);
            }
          } catch {
            // Ignore malformed partial chunks
          }
        }
      }
    }

    callbacks.onDone({
      provider: config.provider,
      model: config.model,
      source: config.provider,
      visionUsed,
    });
  } catch (err: any) {
    callbacks.onError(err, true);
  }
}

/**
 * Execute non-streaming call to Anthropic provider
 */
async function callAnthropic(
  config: LLMConfig,
  options: UnifiedChatOptions
): Promise<UnifiedChatResult> {
  const targetUrl = `${(config.baseUrl || DEFAULT_BASE_URLS.anthropic).replace(/\/+$/, '')}/messages`;
  const timeoutMs = options.timeoutMs || 20000;
  const supportsVision = config.supportsVision && options.images && options.images.length > 0;

  const messages: any[] = [];
  if (options.history && options.history.length > 0) {
    for (const h of options.history.slice(-10)) {
      messages.push({
        role: h.sender === 'user' ? 'user' : 'assistant',
        content: h.text,
      });
    }
  }

  let visionUsed = false;
  if (supportsVision) {
    visionUsed = true;
    const contentParts: any[] = [];
    for (const img of options.images!) {
      contentParts.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.dataBase64,
        },
      });
      if (img.caption) {
        contentParts.push({ type: 'text', text: img.caption });
      }
    }
    contentParts.push({
      type: 'text',
      text: options.message || 'Please analyze this surveillance scene.',
    });
    messages.push({ role: 'user', content: contentParts });
  } else {
    let textContent = options.message || 'Please analyze this surveillance scene.';
    if (options.images && options.images.length > 0 && !config.supportsVision) {
      textContent = `[Note: model cannot see the video - analyzing telemetry only]\n\n${textContent}`;
    }
    messages.push({ role: 'user', content: textContent });
  }

  const payload: any = {
    model: config.model,
    messages,
    max_tokens: options.maxTokens ?? 1024,
    temperature: options.temperature ?? 0.3,
  };
  if (options.systemInstruction) {
    payload.system = options.systemInstruction;
  }

  async function executeFetch(bodyObj: any): Promise<Response> {
    return await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  let res = await executeFetch(payload);

  // If 400 rejection on images, fall back to text-only telemetry
  if (!res.ok && visionUsed && res.status === 400) {
    const errText = await res.text().catch(() => '');
    const isImageError = /image|vision|media_type/i.test(errText);
    if (isImageError) {
      console.warn(`[IBVAP LLM] Anthropic rejected image payload (HTTP 400). Retrying with text-only telemetry.`);
      const textOnlyMessages = messages.map((m) => {
        if (Array.isArray(m.content)) {
          const textPart = m.content.find((p: any) => p.type === 'text')?.text || '';
          return {
            role: m.role,
            content: `[Note: model cannot see the video - analyzing telemetry only]\n\n${textPart}`,
          };
        }
        return m;
      });
      visionUsed = false;
      payload.messages = textOnlyMessages;
      res = await executeFetch(payload);
    }
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Anthropic call failed (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  const replyText = data?.content?.[0]?.text?.trim() || '';
  if (!replyText) {
    throw new Error('EMPTY_RESPONSE');
  }

  return {
    text: replyText,
    provider: config.provider,
    model: config.model,
    source: config.provider,
    visionUsed,
    timestamp: Date.now(),
  };
}

/**
 * Execute streaming call to Anthropic provider
 */
async function streamAnthropic(
  config: LLMConfig,
  options: UnifiedChatOptions,
  callbacks: StreamCallbacks
): Promise<void> {
  const targetUrl = `${(config.baseUrl || DEFAULT_BASE_URLS.anthropic).replace(/\/+$/, '')}/messages`;
  const timeoutMs = options.timeoutMs || 25000;
  const supportsVision = config.supportsVision && options.images && options.images.length > 0;

  const messages: any[] = [];
  if (options.history && options.history.length > 0) {
    for (const h of options.history.slice(-10)) {
      messages.push({
        role: h.sender === 'user' ? 'user' : 'assistant',
        content: h.text,
      });
    }
  }

  let visionUsed = false;
  if (supportsVision) {
    visionUsed = true;
    const contentParts: any[] = [];
    for (const img of options.images!) {
      contentParts.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.dataBase64,
        },
      });
      if (img.caption) {
        contentParts.push({ type: 'text', text: img.caption });
      }
    }
    contentParts.push({
      type: 'text',
      text: options.message || 'Please analyze this surveillance scene.',
    });
    messages.push({ role: 'user', content: contentParts });
  } else {
    let textContent = options.message || 'Please analyze this surveillance scene.';
    if (options.images && options.images.length > 0 && !config.supportsVision) {
      textContent = `[Note: model cannot see the video - analyzing telemetry only]\n\n${textContent}`;
    }
    messages.push({ role: 'user', content: textContent });
  }

  const payload: any = {
    model: config.model,
    messages,
    max_tokens: options.maxTokens ?? 1024,
    temperature: options.temperature ?? 0.3,
    stream: true,
  };
  if (options.systemInstruction) {
    payload.system = options.systemInstruction;
  }

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Anthropic stream failed (${res.status}): ${errBody.slice(0, 300)}`);
  }

  if (!res.body) {
    throw new Error('NO_STREAM_BODY');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue;
        if (trimmed.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(trimmed.slice(6));
            if (parsed?.type === 'content_block_delta' && parsed?.delta?.text) {
              callbacks.onChunk(parsed.delta.text);
            } else if (parsed?.type === 'message_stop') {
              callbacks.onDone({
                provider: config.provider,
                model: config.model,
                source: config.provider,
                visionUsed,
              });
              return;
            }
          } catch {
            // Ignore partial SSE JSON chunks
          }
        }
      }
    }

    callbacks.onDone({
      provider: config.provider,
      model: config.model,
      source: config.provider,
      visionUsed,
    });
  } catch (err: any) {
    callbacks.onError(err, true);
  }
}

function buildGeminiContents(options: UnifiedChatOptions): { contents: any[]; visionUsed: boolean } {
  const contents: any[] = [];
  if (options.history && options.history.length > 0) {
    for (const h of options.history.slice(-10)) {
      const cleanText = String(h?.text || '').trim();
      if (!cleanText) continue;
      const role = h.sender === 'user' ? 'user' : 'model';
      if (contents.length === 0 && role !== 'user') continue;
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts.push({ text: cleanText });
      } else {
        contents.push({ role, parts: [{ text: cleanText }] });
      }
    }
  }

  const currentParts: any[] = [];
  let visionUsed = false;
  if (options.images && options.images.length > 0) {
    visionUsed = true;
    for (const img of options.images) {
      currentParts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.dataBase64,
        },
      });
      if (img.caption) {
        currentParts.push({ text: img.caption });
      }
    }
  }

  currentParts.push({
    text: options.message || 'Please analyze this surveillance scene.',
  });

  contents.push({
    role: 'user',
    parts: currentParts,
  });

  return { contents, visionUsed };
}

/**
 * Execute non-streaming call to Gemini provider
 */
async function callGemini(
  config: LLMConfig,
  options: UnifiedChatOptions
): Promise<UnifiedChatResult> {
  const startMs = Date.now();
  const timeoutMs = options.timeoutMs || 25000;
  const client = createGeminiClient(config.apiKey, config.baseUrl, timeoutMs);
  const { contents, visionUsed } = buildGeminiContents(options);

  const response = await runWithAbortableTimeout(
    (signal) =>
      client.models.generateContent({
        model: config.model,
        contents,
        config: {
          systemInstruction: options.systemInstruction,
          temperature: options.temperature ?? 0.3,
          abortSignal: signal,
          httpOptions: {
            ...(config.baseUrl?.trim() ? { baseUrl: config.baseUrl.trim() } : {}),
            timeout: timeoutMs,
          },
        },
      }),
    timeoutMs
  );
  const candidate = (response as any)?.candidates?.[0];

  if (candidate?.finishReason === 'SAFETY') {
    throw new Error('BLOCKED_BY_SAFETY');
  }

  let replyText = '';
  if (candidate?.content?.parts && Array.isArray(candidate.content.parts)) {
    const textParts = candidate.content.parts
      .filter((p: any) => p.text && !p.thought)
      .map((p: any) => p.text);
    replyText = textParts.join('').trim();
  }

  if (!replyText && (response as any)?.text) {
    try {
      replyText = (response as any).text.trim();
    } catch {}
  }

  if (!replyText) {
    if (candidate?.finishReason === 'MAX_TOKENS') {
      replyText = '[Response truncated due to token limit]';
    } else {
      throw new Error('EMPTY_RESPONSE');
    }
  }

  return {
    text: replyText,
    provider: config.provider,
    model: config.model,
    source: 'gemini',
    visionUsed,
    timestamp: Date.now(),
    latencyMs: Math.max(1, Date.now() - startMs),
  };
}

/**
 * Execute streaming call to Gemini provider
 */
async function streamGemini(
  config: LLMConfig,
  options: UnifiedChatOptions,
  callbacks: StreamCallbacks
): Promise<void> {
  const startMs = Date.now();
  const timeoutMs = options.timeoutMs || 30000;
  const linked = createLinkedTimeoutSignal(timeoutMs);
  try {
    const client = createGeminiClient(config.apiKey, config.baseUrl, timeoutMs);
    const { contents, visionUsed } = buildGeminiContents(options);

    const streamResponse = await client.models.generateContentStream({
      model: config.model,
      contents,
      config: {
        systemInstruction: options.systemInstruction,
        temperature: options.temperature ?? 0.3,
        abortSignal: linked.signal,
        httpOptions: {
          ...(config.baseUrl?.trim() ? { baseUrl: config.baseUrl.trim() } : {}),
          timeout: timeoutMs,
        },
      },
    });

    let hasReceivedAnyText = false;
    for await (const chunk of streamResponse) {
      if (linked.signal.aborted) {
        throw linked.signal.reason || new Error('GEMINI_TIMEOUT');
      }
      const candidate = (chunk as any)?.candidates?.[0];
      if (candidate?.finishReason === 'SAFETY') {
        callbacks.onError(new Error('BLOCKED_BY_SAFETY'), false);
        return;
      }

      let chunkText = '';
      if (candidate?.content?.parts && Array.isArray(candidate.content.parts)) {
        chunkText = candidate.content.parts
          .filter((p: any) => p.text && !p.thought)
          .map((p: any) => p.text)
          .join('');
      } else if (chunk.text) {
        try {
          chunkText = chunk.text;
        } catch {}
      }

      if (chunkText) {
        hasReceivedAnyText = true;
        callbacks.onChunk(chunkText);
      }
    }

    if (!hasReceivedAnyText) {
      callbacks.onError(new Error('EMPTY_RESPONSE'), true);
      return;
    }

    callbacks.onDone({
      provider: config.provider,
      model: config.model,
      source: 'gemini',
      visionUsed,
      latencyMs: Math.max(1, Date.now() - startMs),
    });
  } catch (err: any) {
    callbacks.onError(err, true);
  } finally {
    linked.cleanup();
  }
}

/**
 * Dispatch unified chat to the configured provider
 */
export async function executeUnifiedChat(
  config: LLMConfig,
  options: UnifiedChatOptions
): Promise<UnifiedChatResult> {
  const startMs = Date.now();
  let result: UnifiedChatResult;
  if (config.provider === 'gemini') {
    result = await callGemini(config, options);
  } else if (config.provider === 'openai_compatible') {
    result = await callOpenAICompatible(config, options);
  } else if (config.provider === 'anthropic') {
    result = await callAnthropic(config, options);
  } else {
    throw new Error(`Unsupported provider: ${config.provider}`);
  }
  return result.latencyMs != null
    ? result
    : { ...result, latencyMs: Math.max(1, Date.now() - startMs) };
}

/**
 * Dispatch unified streaming chat to the configured provider
 */
export async function executeUnifiedStreamChat(
  config: LLMConfig,
  options: UnifiedChatOptions,
  callbacks: StreamCallbacks
): Promise<void> {
  if (config.provider === 'gemini') {
    return await streamGemini(config, options, callbacks);
  }
  if (config.provider === 'openai_compatible') {
    return await streamOpenAICompatible(config, options, callbacks);
  }
  if (config.provider === 'anthropic') {
    return await streamAnthropic(config, options, callbacks);
  }
  throw new Error(`Unsupported provider: ${config.provider}`);
}

import express from 'express';
import http from 'node:http';
import net from 'node:net';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import {
  LLMProviderType,
  LLMConfig,
  ProviderStatusState,
  DiscoveredGeminiModel,
  GEMINI_DISCOVERY_TIMEOUT_MS,
  GEMINI_PROBE_TIMEOUT_MS,
  GEMINI_TOTAL_VERIFY_TIMEOUT_MS,
  modelSupportsVision,
  cleanKey,
  probeProvider,
  discoverGeminiModels,
  createGeminiClient,
  classifyGeminiError,
  redactSecrets,
  isRetiredOrSpecializedGeminiModel,
  executeUnifiedChat,
  executeUnifiedStreamChat,
  DEFAULT_MODELS,
  DEFAULT_BASE_URLS,
  ChatHistoryMessage,
  ChatImageInput,
  UnifiedChatOptions,
} from './llmProvider.js';
import {
  parseRequestedTimestamp,
  isFollowUpCorrection,
  classifyCopilotQuery,
  findNearestTimelineFrame,
  buildClipTimelineDigest,
  verifyCopilotTrackReferences,
} from './copilotGrounding.js';
export {
  parseRequestedTimestamp,
  isFollowUpCorrection,
  classifyCopilotQuery,
  findNearestTimelineFrame,
  buildClipTimelineDigest,
  verifyCopilotTrackReferences,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Process-wide stability & crash protection handlers
process.on('unhandledRejection', (reason: any, promise: Promise<any>) => {
  console.error('[IBVAP Gateway] Prevented process exit on Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err: Error) => {
  console.error('[IBVAP Gateway] Prevented process exit on Uncaught Exception:', err);
});

// In-memory API key held after in-app entry (backwards compatible)
export let inMemoryApiKey: string | null = null;

// Multi-provider configuration state
export let activeProvider: LLMProviderType = 'gemini';
export let activeLLMModel: string = 'gemini-3.8-flash';
export let activeBaseUrl: string | undefined = undefined;
export let llmReachable = false;
export let llmLastErrorCode: string | null = null;
export let llmLastErrorMessage: string | null = null;
export let providerStatus: ProviderStatusState = 'NOT_CONFIGURED';
export let discoveredGeminiModels: DiscoveredGeminiModel[] = [];
export let lastVerifiedAt: number | null = null;
export let lastInferenceLatencyMs: number | null = null;
export let inMemoryLLMConfig: {
  provider?: LLMProviderType;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
} | null = null;

export function getEffectiveGeminiKey(): string | null {
  const mem = cleanKey(inMemoryApiKey);
  if (mem) return mem;
  if (inMemoryLLMConfig?.provider === 'gemini' || !inMemoryLLMConfig?.provider) {
    const cfgKey = cleanKey(inMemoryLLMConfig?.apiKey);
    if (cfgKey) return cfgKey;
  }
  return cleanKey(process.env.GEMINI_API_KEY);
}

export function getEffectiveLLMConfig(): LLMConfig | null {
  // 1. In-memory override if set by in-app modal
  if (inMemoryLLMConfig && inMemoryLLMConfig.apiKey && inMemoryLLMConfig.apiKey.length > 5) {
    const provider = inMemoryLLMConfig.provider || 'gemini';
    const model = inMemoryLLMConfig.model || DEFAULT_MODELS[provider];
    return {
      provider,
      apiKey: inMemoryLLMConfig.apiKey,
      baseUrl: inMemoryLLMConfig.baseUrl || DEFAULT_BASE_URLS[provider],
      model,
      supportsVision: modelSupportsVision(provider, model),
    };
  }

  // 2. Explicit or default provider (Gemini is always default)
  const rawProvider = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  let provider: LLMProviderType = 'gemini';
  if (rawProvider === 'openai_compatible' || rawProvider === 'openai') {
    provider = 'openai_compatible';
  } else if (rawProvider === 'anthropic' || rawProvider === 'claude') {
    provider = 'anthropic';
  } else {
    provider = 'gemini';
  }

  // Determine API key
  let apiKey: string | null = cleanKey(process.env.LLM_API_KEY);
  if (!apiKey) {
    if (provider === 'gemini') {
      apiKey = cleanKey(process.env.GEMINI_API_KEY) || inMemoryApiKey;
    } else if (provider === 'openai_compatible') {
      apiKey = cleanKey(process.env.OPENAI_API_KEY);
    } else if (provider === 'anthropic') {
      apiKey = cleanKey(process.env.ANTHROPIC_API_KEY);
    }
  }

  if (!apiKey) return null;

  const rawConfiguredModel =
    cleanKey(process.env.LLM_MODEL) ||
    (provider === 'gemini' ? cleanKey(process.env.GEMINI_MODEL) : null);
  const discoveredFallbackModel =
    provider === 'gemini' &&
    geminiReachable &&
    activeGeminiModel &&
    !isRetiredOrSpecializedGeminiModel(activeGeminiModel)
      ? activeGeminiModel
      : null;
  const model =
    rawConfiguredModel && (provider !== 'gemini' || !isRetiredOrSpecializedGeminiModel(rawConfiguredModel))
      ? rawConfiguredModel
      : discoveredFallbackModel || DEFAULT_MODELS[provider];

  const baseUrl = cleanKey(process.env.LLM_BASE_URL) || DEFAULT_BASE_URLS[provider];

  return {
    provider,
    apiKey,
    baseUrl,
    model,
    supportsVision: modelSupportsVision(provider, model),
  };
}

export function getFailoverChain(): LLMConfig[] {
  const primary = getEffectiveLLMConfig();
  if (!primary) return [];
  const list: LLMConfig[] = [primary];

  if (process.env.LLM_FAILOVER !== 'false') {
    // Backup 1: Gemini if not primary and key exists
    const geminiKey = cleanKey(process.env.GEMINI_API_KEY) || inMemoryApiKey;
    if (geminiKey && primary?.provider !== 'gemini') {
      list.push({
        provider: 'gemini',
        apiKey: geminiKey,
        baseUrl: DEFAULT_BASE_URLS.gemini,
        model: cleanKey(process.env.GEMINI_MODEL) || DEFAULT_MODELS.gemini,
        supportsVision: true,
      });
    }

    // Backup 2: OpenAI-compatible if not primary and key exists
    const openAIKey = cleanKey(process.env.OPENAI_API_KEY);
    if (openAIKey && primary?.provider !== 'openai_compatible') {
      list.push({
        provider: 'openai_compatible',
        apiKey: openAIKey,
        baseUrl: cleanKey(process.env.LLM_BASE_URL) || DEFAULT_BASE_URLS.openai_compatible,
        model: cleanKey(process.env.OPENAI_MODEL) || DEFAULT_MODELS.openai_compatible,
        supportsVision: modelSupportsVision('openai_compatible', cleanKey(process.env.OPENAI_MODEL) || DEFAULT_MODELS.openai_compatible),
      });
    }

    // Backup 3: Anthropic or OpenRouter if not primary and key exists
    const anthropicKey = cleanKey(process.env.ANTHROPIC_API_KEY) || cleanKey(process.env.OPENROUTER_API_KEY);
    if (anthropicKey && primary?.provider !== 'anthropic') {
      const baseUrl = cleanKey(process.env.ANTHROPIC_BASE_URL) || cleanKey(process.env.OPENROUTER_BASE_URL) || DEFAULT_BASE_URLS.anthropic;
      if (anthropicKey.startsWith('sk-or-v1') || baseUrl.includes('openrouter.ai')) {
        const orBaseUrl = baseUrl.includes('/v1') ? baseUrl : `${baseUrl.replace(/\/+$/, '')}/v1`;
        let model = cleanKey(process.env.ANTHROPIC_MODEL) || 'anthropic/claude-haiku-4.5';
        if (model.includes('claude-3-haiku')) {
          model = 'anthropic/claude-haiku-4.5';
        }
        list.push({
          provider: 'openai_compatible',
          apiKey: anthropicKey,
          baseUrl: orBaseUrl,
          model,
          supportsVision: true,
        });
      } else {
        list.push({
          provider: 'anthropic',
          apiKey: anthropicKey,
          baseUrl: baseUrl,
          model: cleanKey(process.env.ANTHROPIC_MODEL) || DEFAULT_MODELS.anthropic,
          supportsVision: modelSupportsVision('anthropic', cleanKey(process.env.ANTHROPIC_MODEL) || DEFAULT_MODELS.anthropic),
        });
      }
    }
  }

  return list;
}

// Load environment variables prioritizing gateway/.env.local, gateway/.env, then root .env, then process.env
// Also protects against Windows Notepad saving .env as .env.txt
export function loadEnvironmentVariables(): boolean {
  const localCandidates = [
    path.resolve(__dirname, '.env.local'),
    path.resolve(process.cwd(), 'gateway/.env.local'),
    path.resolve(__dirname, '.env.local.txt'),
    path.resolve(process.cwd(), 'gateway/.env.local.txt'),
  ];
  const gatewayCandidates = [
    path.resolve(__dirname, '.env'),
    path.resolve(process.cwd(), 'gateway/.env'),
    path.resolve(__dirname, '.env.txt'),
    path.resolve(process.cwd(), 'gateway/.env.txt'),
  ];
  const rootCandidates = [
    path.resolve(__dirname, '../.env'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '../.env.txt'),
    path.resolve(process.cwd(), '.env.txt'),
  ];

  let resolvedApiKey: string | null = null;
  let resolvedModel: string | null = null;
  let resolvedProvider: string | null = null;
  let resolvedLlmKey: string | null = null;
  let resolvedBaseUrl: string | null = null;

  function tryReadFile(filePath: string) {
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const parsed = dotenv.parse(raw);
        if (filePath.endsWith('.txt')) {
          console.log(`[IBVAP Gateway] Note: Loaded environment from ${filePath} (Windows Notepad .txt extension detected).`);
        }
        for (const [k, v] of Object.entries(parsed)) {
          if (process.env[k] === undefined || process.env[k] === '') {
            process.env[k] = v;
          }
        }
        if (!resolvedApiKey && parsed.GEMINI_API_KEY) {
          const clean = parsed.GEMINI_API_KEY.trim().replace(/^["']|["']$/g, '');
          if (clean.length > 5) {
            resolvedApiKey = clean;
          }
        }
        if (!resolvedModel && parsed.GEMINI_MODEL) {
          const clean = parsed.GEMINI_MODEL.trim().replace(/^["']|["']$/g, '');
          if (clean.length > 0) {
            resolvedModel = clean;
          }
        }
        if (!resolvedProvider && parsed.LLM_PROVIDER) {
          resolvedProvider = parsed.LLM_PROVIDER.trim();
        }
        if (!resolvedLlmKey && parsed.LLM_API_KEY) {
          const clean = parsed.LLM_API_KEY.trim().replace(/^["']|["']$/g, '');
          if (clean.length > 5) resolvedLlmKey = clean;
        }
        if (!resolvedBaseUrl && parsed.LLM_BASE_URL) {
          resolvedBaseUrl = parsed.LLM_BASE_URL.trim();
        }
      } catch (err) {
        console.warn(`[IBVAP Gateway] Notice reading ${filePath}:`, err);
      }
    }
  }

  // 1. gateway/.env.local (and .txt)
  for (const p of localCandidates) tryReadFile(p);
  // 2. gateway/.env (and .txt)
  for (const p of gatewayCandidates) tryReadFile(p);
  // 3. root .env (and .txt)
  for (const p of rootCandidates) tryReadFile(p);

  // 4. process.env fallback
  if (!resolvedApiKey && process.env.GEMINI_API_KEY) {
    const clean = process.env.GEMINI_API_KEY.trim().replace(/^["']|["']$/g, '');
    if (clean.length > 5) resolvedApiKey = clean;
  }
  if (!resolvedModel && process.env.GEMINI_MODEL) {
    const clean = process.env.GEMINI_MODEL.trim().replace(/^["']|["']$/g, '');
    if (clean.length > 0) resolvedModel = clean;
  }

  if (resolvedApiKey) {
    process.env.GEMINI_API_KEY = resolvedApiKey;
  } else {
    delete process.env.GEMINI_API_KEY;
  }
  if (resolvedModel) {
    process.env.GEMINI_MODEL = resolvedModel;
  }

  const hasKey = Boolean(getEffectiveGeminiKey() || getEffectiveLLMConfig());
  console.log(`[IBVAP Gateway] Gemini key loaded: ${Boolean(getEffectiveGeminiKey()) ? 'yes' : 'no'}`);
  return hasKey;
}

loadEnvironmentVariables();

export const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const GEMINI_TIMEOUT_MS = 20000;
const CORE_SERVICE_URL = process.env.CORE_SERVICE_URL || 'http://localhost:8080';
const getCoreServiceUrl = (): string => process.env.CORE_SERVICE_URL || CORE_SERVICE_URL;
const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';
const getAiServiceUrl = (): string => process.env.AI_SERVICE_URL || AI_SERVICE_URL;
const AWIROS_SERVICE_URL = process.env.AWIROS_SERVICE_URL || 'http://127.0.0.1:8001';
const getAwirosServiceUrl = (): string => process.env.AWIROS_SERVICE_URL || AWIROS_SERVICE_URL;

// Basic security headers via helmet
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

// Global JSON limit allowing visual surveillance frame snapshots and vehicle crops (max 15MB)
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Route-specific parser for visual surveillance frame snapshots (max 10MB)
const frameJsonParser = express.json({ limit: '10mb' });

// Serve local offline traineddata if requested directly
app.get('/eng.traineddata', (_req, res) => {
  const candidatePaths = [
    path.resolve(__dirname, '../frontend/public/eng.traineddata'),
    path.resolve(process.cwd(), 'frontend/public/eng.traineddata'),
    path.resolve(__dirname, 'public/eng.traineddata'),
    path.resolve(process.cwd(), 'public/eng.traineddata'),
  ];
  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      return res.sendFile(p);
    }
  }
  return res.status(404).send('Offline language data not found');
});

// Serve sample clips for demo scenarios and offline video playback
const candidateSampleDirs = [
  path.resolve(__dirname, '../../samples'),
  path.resolve(__dirname, '../samples'),
  path.resolve(process.cwd(), '../samples'),
  path.resolve(process.cwd(), 'samples'),
];
for (const sDir of candidateSampleDirs) {
  if (fs.existsSync(sDir)) {
    console.log(`[IBVAP Gateway] Serving /samples from: ${sDir}`);
    app.use('/samples', express.static(sDir));
    break;
  }
}

// Rate limiting for AI endpoints: max 300 requests per minute per IP (relaxed on localhost for test suites)
const aiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  skip: (req) => {
    const ip = req.ip || req.socket.remoteAddress || '';
    return ip.includes('127.0.0.1') || ip === '::1' || ip.includes('::ffff:127.0.0.1');
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many AI requests. Please wait a moment before trying again.',
    source: 'fallback',
    reason: 'rate limit exceeded',
  },
});

// Gemini model preferences in priority order (current low-latency & stable models)
export const PREFERRED_GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
];

const initialEnvGeminiModel = cleanKey(process.env.GEMINI_MODEL);
export let activeGeminiModel: string =
  initialEnvGeminiModel && !isRetiredOrSpecializedGeminiModel(initialEnvGeminiModel)
    ? initialEnvGeminiModel
    : PREFERRED_GEMINI_MODELS[0];
export let geminiReachable = false;
export let geminiLastErrorCode: string | null = null;
let geminiClient: GoogleGenAI | null = null;

export async function verifyAndSelectGeminiModel(
  overrideKey?: string,
  preferredModel?: string,
  overrideBaseUrl?: string
): Promise<void> {
  const apiKey = cleanKey(overrideKey) || getEffectiveGeminiKey();
  if (!apiKey) {
    geminiReachable = false;
    llmReachable = false;
    geminiLastErrorCode = 'NO_API_KEY';
    llmLastErrorCode = 'NO_API_KEY';
    llmLastErrorMessage = null;
    providerStatus = 'NOT_CONFIGURED';
    discoveredGeminiModels = [];
    geminiClient = null;
    console.log('[IBVAP Gateway] No GEMINI_API_KEY configured. AI Copilot operates in grounded heuristic fallback mode.');
    return;
  }

  providerStatus = 'CONFIGURING';
  const baseUrlToUse = overrideBaseUrl?.trim() || cleanKey(process.env.LLM_BASE_URL) || activeBaseUrl;
  const envRequestedModel = preferredModel?.trim() || cleanKey(process.env.GEMINI_MODEL) || undefined;
  const requestedModel =
    envRequestedModel && !isRetiredOrSpecializedGeminiModel(envRequestedModel) ? envRequestedModel : undefined;

  try {
    const probe = await probeProvider('gemini', apiKey, requestedModel, baseUrlToUse);
    discoveredGeminiModels = probe.availableModels || [];

    if (probe.success) {
      geminiClient = createGeminiClient(apiKey, baseUrlToUse);
      (geminiClient as any)._apiKey = apiKey;
      activeGeminiModel = probe.model;
      activeLLMModel = probe.model;
      geminiReachable = true;
      llmReachable = true;
      geminiLastErrorCode = null;
      llmLastErrorCode = null;
      llmLastErrorMessage = null;
      providerStatus = 'CONNECTED';
      lastVerifiedAt = Date.now();
      lastInferenceLatencyMs = probe.latencyMs ?? null;
      console.log(
        `[IBVAP Gateway] Gemini connection verified via 1-token inference. Active model: ${activeGeminiModel} (${probe.latencyMs ?? '?'}ms)`
      );
    } else {
      geminiClient = null;
      geminiReachable = false;
      llmReachable = false;
      const mappedStatus: ProviderStatusState =
        probe.status && probe.status !== 'CONNECTED' && probe.status !== 'CONFIGURING' && probe.status !== 'NOT_CONFIGURED'
          ? probe.status
          : 'INFERENCE_FAILED';
      providerStatus = mappedStatus;
      geminiLastErrorCode = probe.errorCode || mappedStatus;
      llmLastErrorCode = geminiLastErrorCode;
      llmLastErrorMessage = redactSecrets(probe.error || 'Gemini verification failed.');
      console.warn(
        `[IBVAP Gateway] Gemini verification failed [${providerStatus}]: ${llmLastErrorMessage}. Operating in offline fallback mode.`
      );
    }
  } catch (err: any) {
    const classified = classifyGeminiError(err);
    geminiClient = null;
    geminiReachable = false;
    llmReachable = false;
    providerStatus = classified.status;
    geminiLastErrorCode = classified.code;
    llmLastErrorCode = classified.code;
    llmLastErrorMessage = classified.message;
    console.warn(`[IBVAP Gateway] Gemini initialization error [${providerStatus}]: ${classified.message}`);
  }
}

export async function verifyAndSelectLLM(): Promise<void> {
  const config = getEffectiveLLMConfig();
  if (!config) {
    llmReachable = false;
    geminiReachable = false;
    llmLastErrorCode = 'NO_API_KEY';
    geminiLastErrorCode = 'NO_API_KEY';
    llmLastErrorMessage = null;
    providerStatus = 'NOT_CONFIGURED';
    discoveredGeminiModels = [];
    console.log('[IBVAP Gateway] No LLM API key configured. AI Copilot operates in grounded heuristic fallback mode.');
    return;
  }

  activeProvider = config.provider;
  activeLLMModel = config.model;
  activeBaseUrl = config.baseUrl;

  if (config.provider === 'gemini') {
    await verifyAndSelectGeminiModel(config.apiKey, config.model, config.baseUrl);
    llmReachable = geminiReachable;
    llmLastErrorCode = geminiLastErrorCode;
    activeLLMModel = activeGeminiModel;
  } else {
    providerStatus = 'CONFIGURING';
    console.log(`[IBVAP Gateway] Verifying ${config.provider} connection (model=${config.model})...`);
    const probe = await probeProvider(config.provider, config.apiKey, config.model, config.baseUrl);
    if (probe.success) {
      llmReachable = true;
      llmLastErrorCode = null;
      llmLastErrorMessage = null;
      providerStatus = 'CONNECTED';
      activeLLMModel = probe.model;
      lastVerifiedAt = Date.now();
      lastInferenceLatencyMs = probe.latencyMs ?? null;
      console.log(`[IBVAP Gateway] ${config.provider} connection verified. Active model: ${activeLLMModel}`);
    } else {
      llmReachable = false;
      providerStatus = probe.status || 'INFERENCE_FAILED';
      llmLastErrorCode = probe.errorCode || 'PROBE_FAILED';
      llmLastErrorMessage = redactSecrets(probe.error || 'Probe failed.');
      console.warn(`[IBVAP Gateway] ${config.provider} probe failed (${llmLastErrorMessage}). Operating in offline fallback mode.`);
    }
  }
}

// Loopback helper: trusts only real TCP socket peer IP, never spoofable Host header
export function isLoopbackRemoteAddress(remoteAddr?: string | null): boolean {
  const ip = (remoteAddr || '').trim();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// Access control: shared token for external calls, strict same-origin / loopback verification for local web UI
export const aiAccessControl: express.RequestHandler = (req, res, next) => {
  const origin = req.headers.origin;
  const host = req.headers.host;
  const secFetchSite = req.headers['sec-fetch-site'];
  const isLoopback = isLoopbackRemoteAddress(req.socket?.remoteAddress || req.ip);

  if (secFetchSite === 'cross-site') {
    return res.status(403).json({
      error: 'Forbidden: cross-site requests are not permitted.',
      source: 'fallback',
      reason: 'forbidden cross-site',
    });
  }

  let parsedOriginHost: string | null = null;
  if (origin) {
    try {
      parsedOriginHost = new URL(origin).host;
    } catch {
      return res.status(403).json({
        error: 'Forbidden: malformed Origin header.',
        source: 'fallback',
        reason: 'malformed origin',
      });
    }
  }

  const configuredToken = process.env.API_ACCESS_TOKEN?.trim();
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const apiKeyHeader = (req.headers['x-api-key'] as string | undefined)?.trim();

  if (configuredToken) {
    if (bearerToken === configuredToken || apiKeyHeader === configuredToken) {
      return next();
    }
    if (isLoopback && parsedOriginHost && host && parsedOriginHost === host) {
      return next();
    }
    return res.status(401).json({
      error: 'Unauthorized: invalid or missing API access token.',
      source: 'fallback',
      reason: 'unauthorized',
    });
  }

  if (parsedOriginHost && host && parsedOriginHost !== host) {
    return res.status(403).json({
      error: 'Forbidden: cross-origin request rejected.',
      source: 'fallback',
      reason: 'forbidden cross-origin',
    });
  }

  if (isLoopback) {
    return next();
  }

  if (parsedOriginHost && host && parsedOriginHost === host) {
    return next();
  }

  return res.status(403).json({
    error: 'Forbidden: external AI access requires API_ACCESS_TOKEN configuration.',
    source: 'fallback',
    reason: 'forbidden',
  });
};

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = getEffectiveGeminiKey();
  if (!apiKey) return null;
  if (!geminiClient || (geminiClient as any)._apiKey !== apiKey) {
    geminiClient = createGeminiClient(apiKey, activeBaseUrl);
    (geminiClient as any)._apiKey = apiKey;
  }
  return geminiClient;
}

// -------------------------------------------------------------
// REQUEST BODY VALIDATION SCHEMAS (ZOD)
// -------------------------------------------------------------

export const dataUrlRegex = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export const chatRequestSchema = z
  .object({
    message: z.string().max(2000, 'Message cannot exceed 2000 characters').optional().default(''),
    history: z
      .array(
        z.object({
          sender: z.enum(['user', 'ai', 'assistant', 'model', 'system']),
          text: z.string().max(2000, 'History text cannot exceed 2000 characters'),
        })
      )
      .max(20, 'History cannot exceed 20 messages')
      .optional()
      .default([]),
    cameraName: z.string().max(100).optional(),
    cameraId: z.string().max(100).optional(),
    analysisId: z.string().max(100).optional(),
    clipHash: z.string().max(128).optional(),
    currentTime: z.number().optional(),
    requestedTimestampSec: z.number().nullable().optional(),
    queryIntent: z.string().max(40).optional(),
    sampledFrames: z
      .array(
        z.object({
          timestampSec: z.number(),
          frameBase64: z
            .string()
            .max(5 * 1024 * 1024)
            .refine(
              (val) => !val || dataUrlRegex.test(val),
              'sampledFrame frameBase64 must be a valid JPEG, PNG, or WebP base64 data URL'
            ),
        })
      )
      .max(4)
      .optional(),
    context: z
      .object({
        cameraId: z.string().max(100).optional(),
        analysisId: z.string().max(100).optional(),
        clipHash: z.string().max(128).optional(),
        cameras: z.array(z.any()).default([]),
        alerts: z.array(z.any()).default([]),
        entities: z.array(z.any()).default([]),
        clipTotalEntities: z.array(z.any()).optional(),
        plates: z.array(z.any()).optional(),
        zones: z.array(z.any()).optional(),
        videoTime: z.number().optional(),
      })
      .passthrough()
      .default({ cameras: [], alerts: [], entities: [] }),
    frameBase64: z
      .string()
      .max(10 * 1024 * 1024, 'Frame payload exceeds 10MB limit')
      .refine(
        (val) => !val || dataUrlRegex.test(val),
        'frameBase64 must be a valid JPEG, PNG, or WebP base64 data URL'
      )
      .optional(),
    motionFrameBase64: z
      .string()
      .max(10 * 1024 * 1024, 'Motion frame payload exceeds 10MB limit')
      .refine(
        (val) => !val || dataUrlRegex.test(val),
        'motionFrameBase64 must be a valid JPEG, PNG, or WebP base64 data URL'
      )
      .optional(),
    attachedCrop: z
      .string()
      .max(5 * 1024 * 1024, 'Attached crop payload exceeds 5MB limit')
      .refine(
        (val) => !val || dataUrlRegex.test(val),
        'attachedCrop must be a valid JPEG, PNG, or WebP base64 data URL'
      )
      .optional(),
    attachedTrackId: z.number().optional(),
    stream: z.boolean().optional(),
  })
  .refine((data) => !!data.message || !!data.frameBase64, {
    message: 'Either message or frameBase64 is required.',
  });

export const explainSceneRequestSchema = z.object({
  frameBase64: z
    .string()
    .max(10 * 1024 * 1024, 'Frame payload exceeds 10MB limit')
    .refine(
      (val) => !val || dataUrlRegex.test(val),
      'frameBase64 must be a valid JPEG, PNG, or WebP base64 data URL'
    )
    .optional(),
  camera: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
  entities: z.array(z.any()).optional().default([]),
  alerts: z.array(z.any()).optional().default([]),
  zones: z.array(z.any()).optional().default([]),
});

// -------------------------------------------------------------
// PROMPT INJECTION HARDENING & TELEMETRY SANITIZATION
// -------------------------------------------------------------

function sanitizeTelemetryString(val: unknown, maxLen = 100): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\x00-\x1F\x7F-\x9F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function countEntities(entities: any[]): {
  pedestrians: number;
  cars: number;
  autoRickshaws: number;
  twoWheelers: number;
  trucksBuses: number;
  vehicles: number;
  total: number;
} {
  let pedestrians = 0;
  let cars = 0;
  let autoRickshaws = 0;
  let twoWheelers = 0;
  let trucksBuses = 0;

  const seenTracks = new Set<string | number>();
  for (const ent of entities || []) {
    const trackId = ent?.id !== undefined ? ent.id : ent;
    if (seenTracks.has(trackId)) continue;
    seenTracks.add(trackId);

    const cls = (ent?.class || '').toLowerCase();
    if (cls === 'person' || cls === 'pedestrian' || cls === 'rider') {
      pedestrians++;
    } else if (cls === 'car' || cls === 'van' || cls === 'suv' || cls === 'vehicle') {
      cars++;
    } else if (cls === 'auto-rickshaw' || cls === 'three-wheeler') {
      autoRickshaws++;
    } else if (cls === 'motorcycle' || cls === 'bicycle' || cls === 'two-wheeler' || cls === 'two_wheeler') {
      twoWheelers++;
    } else if (cls === 'truck' || cls === 'bus' || cls === 'truck/bus') {
      trucksBuses++;
    }
  }
  const vehicles = cars + autoRickshaws + twoWheelers + trucksBuses;
  return {
    pedestrians,
    cars,
    autoRickshaws,
    twoWheelers,
    trucksBuses,
    vehicles,
    total: pedestrians + vehicles,
  };
}

export class AnalysisContextError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.name = 'AnalysisContextError';
  }
}

export interface AuthoritativeAnalysis {
  analysisId: string;
  cameraId: string;
  cameraName?: string;
  clipHash: string;
  clipName?: string;
  status: 'COMPLETED';
  totalVehicles: number;
  totalPedestrians: number;
  totalTracks: number;
  cars: number;
  twoWheelers: number;
  autoRickshaws: number;
  trucksBuses: number;
  movingVehicles: number;
  stationaryVehicles: number;
  confirmedPlates: Array<{ plate: string; vehicle: string; confidence: number; trackId?: number | string }>;
  reviewPlates: Array<{ plate: string; status: string; confidence: number; trackId?: number | string }>;
  unreadableCount: number;
  totalFrames: number;
  durationSec: number;
  totalFrameDetections: number;
  frames: any[];
}

export const MISSING_ANALYSIS_MESSAGE =
  'Completed analysis data is not available for this video yet. Please finish video analysis before requesting a scene summary.';

function normalizePlateText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function isPlaceholderOrGarbledPlate(cleanPlate: string): boolean {
  if (!cleanPlate || cleanPlate.length < 4) return true;
  if (new Set(cleanPlate.split('')).size <= 2) return true;
  const digitCount = (cleanPlate.match(/\d/g) || []).length;
  if (digitCount < 2) return true;
  if (/(UNR[EA]|NREA|READABL)/.test(cleanPlate)) return true;
  return false;
}

function hasCompleteStatutoryPlateFormat(cleanPlate: string): boolean {
  return (
    /^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{3,4}$/.test(cleanPlate) ||
    /^\d{2}BH\d{4}[A-Z]{1,2}$/.test(cleanPlate)
  );
}

export function getAuthoritativeAnalysis(context?: any): AuthoritativeAnalysis | null {
  const run = context?.analysisRun;
  if (!run || String(run.status || '').toUpperCase() !== 'COMPLETED') {
    return null;
  }

  const breakdown = run.classBreakdown || {};
  const cars = Number(breakdown.car ?? 0) || 0;
  const twoWheelers = Number(breakdown.two_wheeler ?? breakdown.twoWheelers ?? 0) || 0;
  const autoRickshaws = Number(breakdown.auto_rickshaw ?? breakdown.autoRickshaws ?? 0) || 0;
  const trucksBuses = Number(breakdown.truck_bus ?? breakdown.trucksBuses ?? 0) || 0;
  const totalVehicles = Number(run.totalVehicles ?? cars + twoWheelers + autoRickshaws + trucksBuses) || 0;
  const totalPedestrians = Number(run.totalPedestrians ?? breakdown.pedestrian ?? 0) || 0;
  const totalTracks = Number(breakdown.totalTracks ?? totalVehicles + totalPedestrians) || (totalVehicles + totalPedestrians);
  const movingVehicles = Number(run.movingCount ?? 0) || 0;
  const stationaryVehicles = Number(run.stationaryCount ?? Math.max(0, totalVehicles - movingVehicles)) || 0;

  const confirmedPlates: Array<{ plate: string; vehicle: string; confidence: number; trackId?: number | string }> = [];
  const reviewPlates: Array<{ plate: string; status: string; confidence: number; trackId?: number | string }> = [];
  const seenPlates = new Set<string>();

  const candidateLists = [
    ...(Array.isArray(run.plateObservations) ? run.plateObservations : []),
    ...(Array.isArray(context?.plates) ? context.plates : []),
  ];

  for (const item of candidateLists) {
    const clean = normalizePlateText(item?.plate || item?.plateNumber || item?.normalizedPlate || item?.plateText);
    if (!clean || clean.length < 6 || isPlaceholderOrGarbledPlate(clean)) {
      continue;
    }
    const recState = String(item?.recognitionState || '').toUpperCase();
    if (recState === 'UNREADABLE') {
      continue;
    }
    const isCompleteFormat = hasCompleteStatutoryPlateFormat(clean);
    const hasTrailingDigits = /\d+$/.test(clean);
    // Exclude prefix-only fragments lacking trailing digits (e.g. KA01MV) from Copilot plate lists
    if (!isCompleteFormat && !hasTrailingDigits) {
      continue;
    }
    if (seenPlates.has(clean)) continue;
    seenPlates.add(clean);

    let conf = typeof item?.confidence === 'number' ? item.confidence : 0;
    if (conf > 0 && conf <= 1.0) conf = Math.round(conf * 1000) / 10;
    else conf = Math.round(conf * 10) / 10;

    const statusStr = String(item?.validationStatus || item?.status || '');
    const isConfirmed =
      isCompleteFormat &&
      conf >= 80 &&
      recState !== 'NEEDS_REVIEW' &&
      !Boolean(item?.isIncompleteCandidate) &&
      (Boolean(item?.isValidFormat) ||
        recState === 'CONFIRMED' ||
        recState === 'TENTATIVE' ||
        statusStr === 'Valid format' ||
        statusStr === 'VERIFIED' ||
        statusStr === 'VALID_FORMAT');

    const vehDesc = [item?.vehicleColor, item?.objectClass || item?.vehicleType]
      .filter(Boolean)
      .join(' ')
      .trim() || 'vehicle';

    if (isConfirmed) {
      confirmedPlates.push({
        plate: clean,
        vehicle: vehDesc,
        confidence: conf,
        trackId: item?.trackId,
      });
    } else if (conf >= 40) {
      reviewPlates.push({
        plate: clean,
        status: statusStr && statusStr !== 'Valid format' ? statusStr : 'Candidate needs review',
        confidence: conf,
        trackId: item?.trackId,
      });
    }
  }

  const frames = Array.isArray(context?.frames) && context.frames.length > 0
    ? context.frames
    : (Array.isArray(run.frames) ? run.frames : []);

  const totalFrames = Number(run.timingMetrics?.totalFrames ?? frames.length) || 0;
  const durationSec = Number(run.timingMetrics?.durationSec ?? 0) || 0;
  const totalFrameDetections = frames.reduce(
    (sum: number, f: any) => sum + (Array.isArray(f?.objects) ? f.objects.length : 0),
    0
  );

  return {
    analysisId: String(run.analysisId || ''),
    cameraId: String(run.cameraId || ''),
    cameraName: run.cameraName ? String(run.cameraName) : undefined,
    clipHash: String(run.clipHash || ''),
    clipName: run.clipName ? String(run.clipName) : undefined,
    status: 'COMPLETED',
    totalVehicles,
    totalPedestrians,
    totalTracks,
    cars,
    twoWheelers,
    autoRickshaws,
    trucksBuses,
    movingVehicles,
    stationaryVehicles,
    confirmedPlates,
    reviewPlates,
    unreadableCount: Math.max(0, totalVehicles - confirmedPlates.length - reviewPlates.length),
    totalFrames,
    durationSec,
    totalFrameDetections,
    frames,
  };
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

function formatClassBreakdownList(auth: AuthoritativeAnalysis): string {
  const parts: string[] = [];
  if (auth.cars > 0) parts.push(`${auth.cars} ${pluralize(auth.cars, 'car', 'cars')}`);
  if (auth.twoWheelers > 0) parts.push(`${auth.twoWheelers} ${pluralize(auth.twoWheelers, 'two-wheeler', 'two-wheelers')}`);
  if (auth.autoRickshaws > 0) parts.push(`${auth.autoRickshaws} ${pluralize(auth.autoRickshaws, 'auto-rickshaw', 'auto-rickshaws')}`);
  if (auth.trucksBuses > 0) parts.push(`${auth.trucksBuses} ${pluralize(auth.trucksBuses, 'truck/bus', 'trucks/buses')}`);
  return parts.length > 0 ? parts.join(', ') : '0 classified vehicles';
}

export function computeOfflineTrackerFallback(context: any, message?: string, cameraName?: string): string {
  const p = (message || '').trim();
  const safeCam = sanitizeTelemetryString(
    cameraName || context?.analysisRun?.cameraName || context?.cameras?.[0]?.name || 'Primary Surveillance Feed',
    60
  );
  const prefix = `[OFFLINE MODE — ONLINE PATH NOT VERIFIED]\n\n`;

  const auth = getAuthoritativeAnalysis(context);
  if (!auth) {
    if (context?.analysisStatus === 'CORE_SERVICE_UNAVAILABLE') {
      return `${prefix}Authoritative analysis data is currently unavailable because Core Service could not be reached. Verify PostgreSQL and Core Service before querying scene telemetry.`;
    }
    return `${prefix}${MISSING_ANALYSIS_MESSAGE}`;
  }

  const vis = Array.isArray(context?.entities) ? context.entities : [];
  const visCounts = countEntities(vis);
  const videoTimeNum = typeof context?.videoTime === 'number' ? context.videoTime : 0;
  const timeStr = `${videoTimeNum.toFixed(1)}s`;
  const alerts = Array.isArray(context?.alerts) ? context.alerts : [];
  const zones = Array.isArray(context?.zones) ? context.zones : [];
  const weapons = Array.isArray(context?.weapons) ? context.weapons : [];

  // 1. Weapons / Threats
  if (/\b(weapons?|firearms?|guns?|rifles?|pistols?|knives?|knife|blades?|threats?)\b/i.test(p)) {
    if (weapons.length > 0) {
      const items = weapons
        .slice(0, 5)
        .map((w: any) => `- Track/Candidate \`${sanitizeTelemetryString(w?.subclass || w?.label || 'weapon_candidate', 40)}\` (${Math.round((w?.confidence || 0) * 100)}%, ${sanitizeTelemetryString(w?.verificationStatus || 'Needs operator verification', 40)})`)
        .join('\n');
      return (
        prefix +
        `### 🛡️ Tactical Threat Assessment: **${safeCam}**\n` +
        `**${weapons.length} Possible Weapon Candidate(s) Flagged** in the analyzed footage:\n${items}\n` +
        `Note: Objects are flagged strictly as weapon candidates requiring operator review; persons are never labeled as armed or hostile.`
      );
    }
    return (
      prefix +
      `### 🛡️ Tactical Threat Assessment: **${safeCam}**\n` +
      `0 possible weapon candidates were flagged across ${auth.totalFrames} analyzed frames on ${safeCam}. All ${auth.totalTracks} tracked objects matched standard traffic/pedestrian classes.`
    );
  }

  // 1b. Follow-up correction handling ("This is not accurate information.")
  if (isFollowUpCorrection(p) && !parseRequestedTimestamp(p)) {
    return (
      prefix +
      `I acknowledge that my earlier response for **${safeCam}** (Run \`${auth.analysisId}\`) may have been inaccurate or inconsistent with what you observed. ` +
      `Please let me know which specific timestamp (for example, \`at 10.0s\`), visible object/track, or license plate needs clarification so I can re-verify against the exact frame and stored records.`
    );
  }

  // 2. Time-specific queries ("what happened at 10.0s?", "at 5.5s", "at 00:10")
  const parsedTs = parseRequestedTimestamp(p);
  if (parsedTs) {
    const queryTime = parsedTs.timestampSec;
    if (queryTime < 0 || (auth.durationSec > 0 && queryTime > auth.durationSec + 0.5)) {
      return (
        prefix +
        `Requested timestamp t = ${queryTime.toFixed(1)}s is outside the active clip duration (0.0s–${auth.durationSec.toFixed(1)}s) on ${safeCam} (Run ID ${auth.analysisId}) and could not be analyzed.`
      );
    }

    let targetFrame: any = null;
    let minDist = Infinity;
    for (const f of auth.frames) {
      if (typeof f?.timestamp !== 'number') continue;
      const d = Math.abs(f.timestamp - queryTime);
      if (d < minDist) {
        minDist = d;
        targetFrame = f;
      }
    }

    if (!targetFrame || minDist > 2.5) {
      return (
        prefix +
        `No stored frame-level timeline sample matches t = ${queryTime.toFixed(1)}s on ${safeCam} (${auth.totalFrames} frames across ${auth.durationSec.toFixed(1)}s, Run ID ${auth.analysisId}). Across the completed clip overall, ${auth.totalVehicles} vehicle(s) and ${auth.totalPedestrians} pedestrian(s) were tracked.`
      );
    }

    const objs = Array.isArray(targetFrame.objects) ? targetFrame.objects : [];
    const frameCounts = countEntities(objs);
    const sampleTracks = objs
      .slice(0, 6)
      .map((o: any) => {
        const plateTag = o?.anpr?.isReadable && o?.anpr?.plateText && !String(o.anpr.plateText).includes('UNREAD')
          ? ` [Plate: ${normalizePlateText(o.anpr.plateText)}]`
          : '';
        return `  • Track #${o?.id ?? '?'} (${sanitizeTelemetryString(o?.class || 'object', 24)})${plateTag}`;
      })
      .join('\n');

    return (
      prefix +
      `### ⏱️ Video Time Event (t = ${targetFrame.timestamp.toFixed(1)}s, requested ${queryTime.toFixed(1)}s):\n` +
      `- **Active Targets in Frame**: ${objs.length} total (${frameCounts.vehicles} vehicle(s), ${frameCounts.pedestrians} pedestrian(s)) on ${safeCam}.\n` +
      (sampleTracks ? `- **Observed Tracks**:\n${sampleTracks}\n` : '') +
      `- **Clip Alerts Logged**: ${alerts.length} incident alert(s).`
    );
  }

  // 3. Alerts / Incidents / "Why did alert fire?"
  if (
    /\bwhy\b/i.test(p) ||
    (/\b(reason|cause|triggered|fired)\b/i.test(p) && /\b(alert|incident|breach|loiter|alarm)\b/i.test(p)) ||
    /\b(alerts?|incidents?|violations?|breaches?)\b/i.test(p)
  ) {
    if (alerts.length > 0) {
      const top = alerts[0];
      const aTitle = sanitizeTelemetryString(top?.title || top?.type || 'Security Violation', 60);
      const aRisk = top?.riskScore ?? 'N/A';
      const aZone = sanitizeTelemetryString(top?.zoneName || top?.cameraName || safeCam, 40);
      const aDesc = sanitizeTelemetryString(top?.description || 'Triggered perimeter rule.', 120);
      return (
        prefix +
        `### ⚠️ Security Incidents Status (${alerts.length} logged on ${safeCam}):\n` +
        `- **Latest Incident**: **${aTitle}** in '**${aZone}**' (Risk Score: ${aRisk}, Status: ${top?.status || 'OPEN'}).\n` +
        `- **Detail**: ${aDesc}`
      );
    }
    return (
      prefix +
      `No security alerts or virtual zone breaches were triggered during completed analysis of ${safeCam} (${auth.totalFrames} frames evaluated across ${auth.totalTracks} tracks).`
    );
  }

  // 4. Plates / ANPR audit
  if (/\b(plates?|anpr|license|registration|vahan|rto|review|unreadable)\b/i.test(p)) {
    const validLines = auth.confirmedPlates.length > 0
      ? auth.confirmedPlates
          .map((cp) => `  • \`[${cp.plate}]\` — ${cp.vehicle} (${cp.confidence}% confidence, valid format)`)
          .join('\n')
      : '  • None verified in high-confidence format.';
    const reviewLines = auth.reviewPlates.length > 0
      ? auth.reviewPlates
          .map((rp) => `  • \`[${rp.plate}]\` (${rp.confidence}% confidence, ${rp.status})`)
          .join('\n')
      : '  • None awaiting manual review.';

    return (
      prefix +
      `### 🚗 License Plate (ANPR) Summary: **${safeCam}**\n` +
      `- **Confirmed Valid Plates (${auth.confirmedPlates.length})**:\n${validLines}\n` +
      `- **Needs Review (${auth.reviewPlates.length})**:\n${reviewLines}\n` +
      `- **Without Readable Plate (${auth.unreadableCount})**: ${auth.unreadableCount} of ${auth.totalVehicles} tracked vehicle(s) had no readable plate.`
    );
  }

  // 5. Counts / "How many vehicles and pedestrians?"
  if (
    /\b(how many|count|totals?|breakdown)\b/i.test(p) ||
    (/\b(pedestrians?|people|persons?)\b/i.test(p) && /\b(vehicles?|cars?|auto-rickshaws?|two-wheelers?|motorcycles?)\b/i.test(p))
  ) {
    const frameDetInfo = auth.totalFrameDetections > 0
      ? ` Frame-level detections across all ${auth.totalFrames} analyzed frames total ${auth.totalFrameDetections}.`
      : '';
    return (
      prefix +
      `Completed analysis (Run \`${auth.analysisId}\`) on ${safeCam} tracked ${auth.totalVehicles} unique ${pluralize(auth.totalVehicles, 'vehicle', 'vehicles')} (${formatClassBreakdownList(auth)}) and ${auth.totalPedestrians} unique ${pluralize(auth.totalPedestrians, 'pedestrian', 'pedestrians')} across ${auth.totalTracks} total ${pluralize(auth.totalTracks, 'track', 'tracks')}. ` +
      `Of the ${auth.totalVehicles} ${pluralize(auth.totalVehicles, 'vehicle', 'vehicles')}, ${auth.movingVehicles} were moving and ${auth.stationaryVehicles} were stationary. ` +
      `At playback time ${timeStr}, ${visCounts.vehicles} ${pluralize(visCounts.vehicles, 'vehicle', 'vehicles')} and ${visCounts.pedestrians} ${pluralize(visCounts.pedestrians, 'pedestrian', 'pedestrians')} are currently visible in frame.${frameDetInfo}`
    );
  }

  // 6. Zones / Perimeter
  if (/\b(zones?|perimeter|shoulder|boundary|geofence|fences?)\b/i.test(p)) {
    if (zones.length > 0) {
      const zoneNames = zones.slice(0, 5).map((z: any) => `'${sanitizeTelemetryString(z?.name || 'Zone', 40)}'`).join(', ');
      return (
        prefix +
        `### 📍 Monitored Virtual Zones: **${safeCam}**\n` +
        `- **Configured Zones (${zones.length})**: ${zoneNames}.\n` +
        `- **Incidents Triggered**: ${alerts.length} alert(s) associated with this camera.`
      );
    }
    return (
      prefix +
      `No virtual security zones are configured on ${safeCam}. Monitoring ran full-frame across ${auth.totalFrames} frames with ${alerts.length} incident alert(s).`
    );
  }

  // 7. Recommendations
  if (/\b(recommend|recommendation|action|suggest|next steps?|response)\b/i.test(p)) {
    const recs: string[] = [];
    if (auth.reviewPlates.length > 0) {
      recs.push(
        `1. **Audit Low-Confidence Plates**: Review ${auth.reviewPlates.length} candidate read(s) (${auth.reviewPlates.map((r) => r.plate).join(', ')}) in the Vehicle Registry.`
      );
    }
    if (alerts.length > 0) {
      recs.push(`${recs.length + 1}. **Triage Security Alerts**: Review ${alerts.length} open/logged alert(s) in the Alerts panel.`);
    }
    if (zones.length === 0) {
      recs.push(`${recs.length + 1}. **Configure Virtual Zones**: Add tripwire or exclusion zones in Camera Settings if perimeter alerts are needed.`);
    }
    if (recs.length === 0) {
      recs.push(`1. **Normal Monitoring**: Continue routine surveillance; all ${auth.totalTracks} tracks passed without open alerts or pending plate reviews.`);
    }
    return prefix + `### 📋 Tactical Recommendations: **${safeCam}**\n` + recs.join('\n');
  }

  // 8. Overview / Explain what's going on / Default catch-all (strictly 3-4 grounded sentences)
  const plateSentence = auth.confirmedPlates.length > 0
    ? `High-confidence ANPR resolved ${auth.confirmedPlates.length} valid plate(s): ${auth.confirmedPlates.map((cp) => `${cp.plate} (${cp.vehicle})`).join(', ')}${auth.reviewPlates.length > 0 ? `, while ${auth.reviewPlates.length} candidate(s) (${auth.reviewPlates.map((r) => r.plate).join(', ')}) need operator review` : ''}.`
    : `ANPR resolved 0 high-confidence plates across ${auth.totalVehicles} tracked vehicle(s)${auth.reviewPlates.length > 0 ? `, with ${auth.reviewPlates.length} candidate(s) flagged for review` : ''}.`;

  const alertSentence = alerts.length > 0
    ? `Security monitoring logged ${alerts.length} alert(s) on this camera.`
    : `No security alerts or virtual zone breaches were recorded across the ${auth.totalFrames} analyzed frame(s).`;

  return (
    prefix +
    `Completed analysis on ${safeCam} (Run \`${auth.analysisId}\`) tracked ${auth.totalVehicles} unique ${pluralize(auth.totalVehicles, 'vehicle', 'vehicles')} (${formatClassBreakdownList(auth)}) and ${auth.totalPedestrians} unique ${pluralize(auth.totalPedestrians, 'pedestrian', 'pedestrians')} across ${auth.totalTracks} ${pluralize(auth.totalTracks, 'track', 'tracks')}. ` +
    `Motion summary recorded ${auth.movingVehicles} moving and ${auth.stationaryVehicles} stationary ${pluralize(auth.totalVehicles, 'vehicle', 'vehicles')}. ` +
    `${plateSentence} ${alertSentence}`
  );
}

export function buildCompactTelemetryBlock(context: any, cameraName?: string): string {
  const safeCam = sanitizeTelemetryString(
    cameraName || context?.analysisRun?.cameraName || context?.cameras?.[0]?.name || 'Primary Surveillance Feed',
    60
  );
  const videoTimeNum = typeof context?.videoTime === 'number' && Number.isFinite(context.videoTime) ? context.videoTime : 0;
  const videoTime = `${videoTimeNum.toFixed(1)}s`;
  const auth = getAuthoritativeAnalysis(context);
  const entities = Array.isArray(context?.entities) ? context.entities : [];
  const alerts = Array.isArray(context?.alerts) ? context.alerts : [];

  const verifiedFrameTracks = entities.slice(0, 25).map((e: any) => ({
    id: e?.id,
    class: e?.class,
    bbox: e?.bbox ? { x: Math.round((e.bbox.x || 0) * 100) / 100, y: Math.round((e.bbox.y || 0) * 100) / 100, w: Math.round((e.bbox.width || 0) * 100) / 100, h: Math.round((e.bbox.height || 0) * 100) / 100 } : undefined,
    speedPxPerSec: typeof e?.speed === 'number' ? Math.round(e.speed) : undefined,
    plateStatus: e?.anpr?.isReadable ? `${e.anpr.plateText} (${e.anpr.isValidFormat ? 'valid' : 'review'})` : undefined,
  }));
  const verifiedTrackIdsAtTimestamp = verifiedFrameTracks
    .map((t: any) => t?.id)
    .filter((id: any) => id !== undefined && id !== null);

  const activeAlerts = alerts.slice(0, 8).map((a: any) => ({
    title: a?.title || a?.type,
    severity: a?.severity,
    risk: a?.riskScore,
    zone: a?.zoneName,
    videoTime: typeof a?.videoTime === 'number' ? Number(a.videoTime.toFixed(1)) : undefined,
  }));

  const frameAlignedEvents = alerts
    .filter((a: any) => typeof a?.videoTime === 'number' && Math.abs(a.videoTime - videoTimeNum) <= 2.5)
    .map((a: any) => ({
      title: a?.title || a?.type,
      severity: a?.severity,
      videoTime: Number(a.videoTime.toFixed(1)),
      zone: a?.zoneName,
    }));

  const timelineDigest =
    context?.includeTimelineDigest && auth?.frames && auth.frames.length > 0
      ? buildClipTimelineDigest(auth.frames, 5)
      : undefined;

  return JSON.stringify(
    {
      camera: safeCam,
      videoTime,
      analysisStatus: auth ? 'COMPLETED' : (context?.analysisStatus || 'NOT_COMPLETED'),
      authoritativeRun: auth
        ? {
            analysisId: auth.analysisId,
            clipHash: auth.clipHash,
            totalVehicles: auth.totalVehicles,
            totalPedestrians: auth.totalPedestrians,
            totalTracks: auth.totalTracks,
            cars: auth.cars,
            twoWheelers: auth.twoWheelers,
            autoRickshaws: auth.autoRickshaws,
            trucksBuses: auth.trucksBuses,
            movingVehicles: auth.movingVehicles,
            stationaryVehicles: auth.stationaryVehicles,
            confirmedPlates: auth.confirmedPlates,
            reviewPlates: auth.reviewPlates,
            totalFrames: auth.totalFrames,
            durationSec: auth.durationSec,
          }
        : null,
      visibleCountsNow: countEntities(entities),
      verifiedTrackIdsAtTimestamp,
      verifiedFrameTracks,
      frameAlignedEvents,
      ...(timelineDigest ? { timelineDigest } : {}),
      activeAlerts,
    },
    null,
    2
  );
}

// Authoritative context enrichment strictly from Core Service PostgreSQL / matched clip cache
export async function enrichTelemetryContext(
  context: any,
  identifiers?: { cameraId?: string; analysisId?: string; clipHash?: string },
  options?: { coreServiceUrl?: string; analysisCacheDir?: string }
): Promise<any> {
  const coreUrl = options?.coreServiceUrl || getCoreServiceUrl();
  const candidateCacheDirs = [
    options?.analysisCacheDir,
    process.env.ANALYSIS_CACHE_DIR,
    path.resolve(process.cwd(), '.cache', 'video_analysis'),
    path.resolve(__dirname, '..', '.cache', 'video_analysis'),
    path.resolve(__dirname, '../..', '.cache', 'video_analysis'),
  ].filter(Boolean) as string[];
  const cacheDir = candidateCacheDirs.find((d) => fs.existsSync(d)) || candidateCacheDirs[0];

  const requestedCameraId =
    sanitizeTelemetryString(identifiers?.cameraId || context?.cameraId || context?.cameras?.[0]?.id, 100) || undefined;
  const requestedAnalysisId =
    sanitizeTelemetryString(identifiers?.analysisId || context?.analysisId, 100) || undefined;
  const requestedClipHash =
    sanitizeTelemetryString(identifiers?.clipHash || context?.clipHash, 128) || undefined;

  const safeContext: any = {
    cameraId: requestedCameraId,
    analysisId: requestedAnalysisId,
    clipHash: requestedClipHash,
    cameras: Array.isArray(context?.cameras) ? [...context.cameras] : [],
    alerts: [],
    entities: Array.isArray(context?.entities) ? [...context.entities] : [],
    weapons: Array.isArray(context?.weapons) ? [...context.weapons] : [],
    plates: [],
    zones: Array.isArray(context?.zones) ? [...context.zones] : [],
    videoTime: typeof context?.videoTime === 'number' ? context.videoTime : undefined,
    analysisRun: null,
    analysisStatus: 'NOT_COMPLETED',
    frames: [],
  };

  // 1. Fetch & validate authoritative AnalysisRun from Core Service DB
  let matchedRun: any = null;
  if (requestedAnalysisId) {
    let runRes: Response;
    try {
      runRes = await fetch(`${coreUrl}/api/analyses/${encodeURIComponent(requestedAnalysisId)}`, {
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      throw new AnalysisContextError(
        503,
        'CORE_SERVICE_UNAVAILABLE',
        'Authoritative analysis database is unreachable.'
      );
    }

    if (runRes.status === 404) {
      throw new AnalysisContextError(
        404,
        'ANALYSIS_NOT_FOUND',
        `Analysis run "${requestedAnalysisId}" was not found.`
      );
    }
    if (!runRes.ok) {
      throw new AnalysisContextError(
        503,
        'CORE_SERVICE_ERROR',
        `Core Service returned HTTP ${runRes.status} loading analysis run.`
      );
    }

    matchedRun = await runRes.json();
    if (requestedCameraId && matchedRun.cameraId && matchedRun.cameraId !== requestedCameraId) {
      throw new AnalysisContextError(
        403,
        'ANALYSIS_CAMERA_MISMATCH',
        `Analysis run "${requestedAnalysisId}" belongs to camera "${matchedRun.cameraId}", not "${requestedCameraId}".`
      );
    }
    if (requestedClipHash && matchedRun.clipHash && matchedRun.clipHash !== requestedClipHash) {
      throw new AnalysisContextError(
        400,
        'ANALYSIS_CLIP_MISMATCH',
        `Analysis run "${requestedAnalysisId}" clip hash mismatch.`
      );
    }
  } else if (requestedCameraId) {
    try {
      const camRunsRes = await fetch(
        `${coreUrl}/api/analyses/by-camera/${encodeURIComponent(requestedCameraId)}`,
        { signal: AbortSignal.timeout(1500) }
      );
      if (camRunsRes.ok) {
        const runs = await camRunsRes.json();
        if (Array.isArray(runs) && runs.length > 0) {
          const clipFiltered = requestedClipHash
            ? runs.filter((r: any) => r?.clipHash === requestedClipHash)
            : runs;
          const completed = clipFiltered.find((r: any) => String(r?.status || '').toUpperCase() === 'COMPLETED');
          matchedRun = completed || clipFiltered[0] || null;
        }
      } else if (camRunsRes.status >= 500) {
        safeContext.analysisStatus = 'CORE_SERVICE_UNAVAILABLE';
      }
    } catch {
      safeContext.analysisStatus = 'CORE_SERVICE_UNAVAILABLE';
    }
  }

  if (matchedRun) {
    const runStatus = String(matchedRun.status || '').toUpperCase();
    safeContext.analysisStatus = runStatus || 'INCOMPLETE';
    if (runStatus === 'COMPLETED') {
      safeContext.analysisRun = matchedRun;
      safeContext.analysisId = matchedRun.analysisId;
      safeContext.clipHash = matchedRun.clipHash;

      // Load frame-level timeline ONLY if clipHash strictly matches an exact 16-hex hash file
      if (
        typeof matchedRun.clipHash === 'string' &&
        /^[a-f0-9]{16}$/i.test(matchedRun.clipHash) &&
        fs.existsSync(cacheDir)
      ) {
        try {
          const exactCachePath = path.join(cacheDir, `${matchedRun.clipHash}.json`);
          if (fs.existsSync(exactCachePath)) {
            const raw = fs.readFileSync(exactCachePath, 'utf-8');
            const cachedJson = JSON.parse(raw);
            if (Array.isArray(cachedJson?.frames)) {
              safeContext.frames = cachedJson.frames;
            }
          }
        } catch (err) {
          console.warn('[IBVAP Gateway] Failed reading matched clip frame cache:', err);
        }
      }
    }
  }

  // 2. Fetch authoritative alerts scoped to active cameraId from Core Service
  try {
    const alertsRes = await fetch(`${coreUrl}/api/alerts`, { signal: AbortSignal.timeout(1000) });
    if (alertsRes.ok) {
      const liveAlerts = await alertsRes.json();
      if (Array.isArray(liveAlerts)) {
        safeContext.alerts = requestedCameraId
          ? liveAlerts.filter((a: any) => !a?.cameraId || a.cameraId === requestedCameraId)
          : liveAlerts;
      }
    }
  } catch {
    // Non-fatal; fallback keeps empty or scoped live UI alerts
  }

  if (safeContext.alerts.length === 0 && Array.isArray(context?.alerts)) {
    safeContext.alerts = requestedCameraId
      ? context.alerts.filter((a: any) => !a?.cameraId || a.cameraId === requestedCameraId)
      : [...context.alerts];
  }

  // 3. Fetch authoritative vehicles strictly scoped by cameraId and/or analysisId
  const vehicleParams = new URLSearchParams();
  if (matchedRun?.cameraId || requestedCameraId) {
    vehicleParams.set('cameraId', matchedRun?.cameraId || requestedCameraId!);
  }
  if (matchedRun?.analysisId || requestedAnalysisId) {
    vehicleParams.set('analysisId', matchedRun?.analysisId || requestedAnalysisId!);
  }
  if (vehicleParams.toString()) {
    try {
      const vehRes = await fetch(`${coreUrl}/api/vehicles?${vehicleParams.toString()}`, {
        signal: AbortSignal.timeout(1000),
      });
      if (vehRes.ok) {
        const livePlates = await vehRes.json();
        if (Array.isArray(livePlates)) {
          safeContext.plates = livePlates;
        }
      }
    } catch {
      // Non-fatal when vehicle records endpoint unavailable
    }
  }

  // 4. Fetch cameras from Core Service if cameras empty
  if (safeContext.cameras.length === 0) {
    try {
      const camRes = await fetch(`${coreUrl}/api/cameras`, { signal: AbortSignal.timeout(1000) });
      if (camRes.ok) {
        const liveCams = await camRes.json();
        if (Array.isArray(liveCams)) {
          safeContext.cameras = requestedCameraId
            ? liveCams.filter((c: any) => c?.id === requestedCameraId)
            : liveCams;
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return safeContext;
}

// -------------------------------------------------------------
// LOCAL GROUNDED FALLBACK REASONING ENGINE
// -------------------------------------------------------------

export function generateGroundedFallbackResponse(
  prompt: string,
  context: any,
  cameraName?: string
): string {
  return computeOfflineTrackerFallback(context, prompt, cameraName);
}

// -------------------------------------------------------------
// API ROUTES
// -------------------------------------------------------------

let cachedDownstreamHealth: {
  aiHealth: any;
  coreHealth: any;
  awirosHealth: any;
  timestamp: number;
} | null = null;

async function probeServiceHealthJson(url: string, timeoutMs = 2000): Promise<any> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (r.ok && parsed && typeof parsed === 'object') {
      return parsed;
    }
    if (parsed && typeof parsed === 'object') {
      return { status: parsed.status || 'offline', httpStatus: r.status, ...parsed };
    }
    return { status: 'offline', reachable: false, httpStatus: r.status, details: `HTTP ${r.status}` };
  } catch (err: any) {
    return { status: 'offline', reachable: false, details: err?.message || 'unreachable' };
  }
}

app.get('/api/health', async (req, res) => {
  const now = Date.now();
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  let aiHealth: any;
  let coreHealth: any;
  let awirosHealth: any;

  const aiUrl = getAiServiceUrl();
  const coreUrl = getCoreServiceUrl();
  const awirosUrl = getAwirosServiceUrl();

  if (!forceRefresh && cachedDownstreamHealth && (now - cachedDownstreamHealth.timestamp < 2000)) {
    aiHealth = cachedDownstreamHealth.aiHealth;
    coreHealth = cachedDownstreamHealth.coreHealth;
    awirosHealth = cachedDownstreamHealth.awirosHealth;
  } else {
    const [aiResult, coreResult, awirosResult] = await Promise.all([
      probeServiceHealthJson(`${aiUrl}/health`, 2000),
      probeServiceHealthJson(`${coreUrl}/api/health`, 2000),
      probeServiceHealthJson(`${awirosUrl}/health`, 2000),
    ]);

    aiHealth = aiResult;
    coreHealth = coreResult;
    awirosHealth = awirosResult;

    cachedDownstreamHealth = {
      aiHealth,
      coreHealth,
      awirosHealth,
      timestamp: now,
    };
  }

  const effectiveConfig = getEffectiveLLMConfig();
  const hasGeminiKeyConfigured = !!getEffectiveGeminiKey() || effectiveConfig?.provider === 'gemini';
  const hasAnyKeyConfigured = !!effectiveConfig;
  const resolvedProviderStatus: ProviderStatusState = !hasAnyKeyConfigured
    ? 'NOT_CONFIGURED'
    : llmReachable
      ? 'CONNECTED'
      : providerStatus === 'NOT_CONFIGURED'
        ? 'INFERENCE_FAILED'
        : providerStatus;

  const coreReachable = String(coreHealth?.status || '').toLowerCase() !== 'offline';
  const dbInfo = coreHealth?.services?.database
    ? coreHealth.services.database
    : {
        status: 'OFFLINE',
        engine: 'UNAVAILABLE',
        url: null,
        error: coreReachable
          ? 'Core health response omitted database telemetry'
          : (coreHealth?.details || 'Core service unreachable — database status unavailable'),
      };

  const dbUp = String(dbInfo?.status || '').toUpperCase() === 'UP';
  const coreUp = String(coreHealth?.status || '').toLowerCase() === 'ok' &&
    String(coreHealth?.services?.['core-service'] || 'UP').toUpperCase() === 'UP';
  const aiUp = String(aiHealth?.status || '').toLowerCase() === 'ok';
  const awirosUp = String(awirosHealth?.status || '').toLowerCase() === 'ok';

  const infraStatus: 'ONLINE' | 'DEGRADED' | 'OFFLINE' =
    coreUp && dbUp && aiUp
      ? 'ONLINE'
      : !coreUp && !aiUp && !dbUp
        ? 'OFFLINE'
        : 'DEGRADED';

  res.json({
    status: coreUp && dbUp && aiUp ? 'ok' : 'degraded',
    infraStatus,
    gateway: 'online',
    provider: activeProvider,
    activeProvider: llmReachable ? activeProvider : 'offline',
    providerStatus: resolvedProviderStatus,
    verified: llmReachable,
    model: activeLLMModel || activeGeminiModel,
    hasKey: hasAnyKeyConfigured,
    hasGeminiKey: hasGeminiKeyConfigured,
    geminiReachable: (activeProvider === 'gemini' && llmReachable) || geminiReachable,
    reachable: llmReachable,
    visionSupported: modelSupportsVision(activeProvider, activeLLMModel),
    lastErrorCode: hasAnyKeyConfigured ? (llmLastErrorCode || geminiLastErrorCode) : 'NO_API_KEY',
    lastErrorMessage: hasAnyKeyConfigured && llmLastErrorMessage ? redactSecrets(llmLastErrorMessage) : null,
    lastVerifiedAt,
    lastInferenceLatencyMs,
    inMemoryOnly: Boolean(inMemoryApiKey || inMemoryLLMConfig?.apiKey),
    savedToDisk: false,
    failoverChain: getFailoverChain().map((c) => ({ provider: c.provider, model: c.model })),
    services: {
      gateway: { status: 'online', port: PORT },
      aiService: { url: aiUrl, ...aiHealth },
      coreService: { url: coreUrl, ...coreHealth },
      database: dbInfo,
      awirosService: { url: awirosUrl, ...awirosHealth },
    },
    degradedReasons: [
      ...(!coreUp ? ['core-service unavailable'] : []),
      ...(!dbUp ? [`database ${String(dbInfo?.status || 'OFFLINE')}`] : []),
      ...(!aiUp ? ['ai-service unavailable'] : []),
      ...(!awirosUp ? ['awiros-service unavailable'] : []),
    ],
    timestamp: Date.now(),
  });
});

app.get('/api/ai/models', async (req, res) => {
  const effectiveConfig = getEffectiveLLMConfig();
  const requestedProvider = (req.query.provider as LLMProviderType | undefined) || activeProvider;
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

  if (requestedProvider === 'gemini') {
    const geminiKey = getEffectiveGeminiKey();
    if (!geminiKey) {
      return res.json({
        activeProvider: 'offline',
        activeModel: null,
        configured: false,
        verified: false,
        providerStatus: 'NOT_CONFIGURED' as ProviderStatusState,
        availableModels: [],
        message: 'Configure a Gemini API key to discover compatible models.',
      });
    }

    if (forceRefresh || discoveredGeminiModels.length === 0) {
      const reqAc = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) reqAc.abort(new Error('Client disconnected'));
      });
      const discovery = await discoverGeminiModels(geminiKey, activeBaseUrl, {
        timeoutMs: GEMINI_DISCOVERY_TIMEOUT_MS,
        abortSignal: reqAc.signal,
      });
      if (res.writableEnded || reqAc.signal.aborted) return;
      if (discovery.errorStatus) {
        return res.json({
          activeProvider: llmReachable ? activeProvider : 'offline',
          activeModel: activeLLMModel || activeGeminiModel,
          configured: true,
          verified: false,
          providerStatus: discovery.errorStatus,
          errorCode: discovery.errorCode,
          error: discovery.errorMessage,
          availableModels: [],
        });
      }
      discoveredGeminiModels = discovery.models;
    }

    const mapped = discoveredGeminiModels.map((m) => ({
      id: m.id,
      name: m.recommended ? `${m.displayName} (Recommended)` : m.displayName,
      displayName: m.displayName,
      vision: m.supportsImageInput,
      supportsGenerateContent: m.supportsGenerateContent,
      recommended: m.recommended,
    }));

    return res.json({
      activeProvider: llmReachable ? activeProvider : 'offline',
      activeModel: activeLLMModel || activeGeminiModel,
      configured: true,
      verified: llmReachable,
      providerStatus: llmReachable ? 'CONNECTED' : providerStatus,
      availableModels: mapped,
    });
  }

  const nonGeminiModels: Record<'anthropic' | 'openai_compatible', Array<{ id: string; name: string; vision: boolean }>> = {
    anthropic: [
      { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku (Fast)', vision: true },
      { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', vision: true },
    ],
    openai_compatible: [
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini (Fast)', vision: true },
      { id: 'gpt-4o', name: 'GPT-4o', vision: true },
    ],
  };

  res.json({
    activeProvider: llmReachable ? requestedProvider : 'offline',
    activeModel: activeLLMModel,
    configured: !!effectiveConfig && llmReachable,
    verified: llmReachable,
    providerStatus: effectiveConfig ? (llmReachable ? 'CONNECTED' : providerStatus) : 'NOT_CONFIGURED',
    availableModels: nonGeminiModels[requestedProvider === 'anthropic' ? 'anthropic' : 'openai_compatible'],
  });
});

// Official Parivahan / VAHAN vehicle registry lookup proxy
app.get('/api/registry/vahan/:plateNumber', async (req, res) => {
  const plateNumber = encodeURIComponent(req.params.plateNumber);
  const targetUrl = `${AI_SERVICE_URL}/registry/vahan/${plateNumber}`;
  try {
    const upstreamRes = await fetch(targetUrl, { signal: AbortSignal.timeout(5000) });
    const data = await upstreamRes.json();
    res.status(upstreamRes.status).json(data);
  } catch (err: any) {
    res.status(502).json({
      status: 'error',
      lookupStatus: 'OFFLINE',
      message: 'Vehicle registry lookup service is currently unreachable.',
      error: err.message,
    });
  }
});

// RTSP / IP Video Stream Ingestion & Verification Proxy (PRD P0 FR-01/02)
function isUnsafeStreamHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = (parsed.hostname || '').toLowerCase();
    if (!host) return 'Stream URL missing hostname.';
    if (
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host === 'metadata.google.internal' ||
      host === 'metadata.goog'
    ) {
      return 'Blocked access to cloud metadata IP range.';
    }
    if (process.env.BLOCK_PRIVATE_STREAMS === 'true') {
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
        return 'Private/loopback stream endpoints are blocked by server policy.';
      }
    }
    return null;
  } catch {
    return 'Malformed stream URL.';
  }
}

app.post('/api/streams/validate', aiRateLimiter, aiAccessControl, async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ status: 'error', errorCode: 'INVALID_URL', valid: false, reachable: false, message: 'Stream URL is required' });
  }

  const cleanUrl = url.trim();
  const safeUrl = redactSecrets(cleanUrl);
  const isRtsp = cleanUrl.toLowerCase().startsWith('rtsp://');
  const isHttp = cleanUrl.toLowerCase().startsWith('http://') || cleanUrl.toLowerCase().startsWith('https://');

  if (!isRtsp && !isHttp) {
    return res.status(400).json({
      status: 'error',
      errorCode: 'INVALID_URL',
      valid: false,
      reachable: false,
      message: 'Invalid stream protocol. Expected rtsp:// or http(s)://',
    });
  }

  const safetyErr = isUnsafeStreamHost(cleanUrl);
  if (safetyErr) {
    return res.status(400).json({
      status: 'error',
      errorCode: 'INVALID_URL',
      valid: false,
      reachable: false,
      message: safetyErr,
    });
  }

  try {
    const validateHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (process.env.SERVICE_TOKEN) {
      validateHeaders['x-service-token'] = process.env.SERVICE_TOKEN;
    }
    const upstreamRes = await fetch(`${getAiServiceUrl()}/streams/validate`, {
      method: 'POST',
      headers: validateHeaders,
      body: JSON.stringify({ url: cleanUrl }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await upstreamRes.json();
    const safeMsg = data?.message ? redactSecrets(String(data.message)) : undefined;
    return res.status(upstreamRes.status).json({
      ...data,
      ...(safeMsg ? { message: safeMsg } : {}),
      valid: Boolean(data?.valid),
      reachable: Boolean(data?.reachable ?? data?.valid),
    });
  } catch (err: any) {
    return res.json({
      status: 'unreachable',
      errorCode: 'UNREACHABLE',
      valid: false,
      reachable: false,
      protocol: isRtsp ? 'RTSP' : 'HTTP/HLS',
      message: `Unable to load media stream (${safeUrl}). Stream validator unavailable: ${redactSecrets(err?.message || 'connection failed')}`,
    });
  }
});

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'expect',
  'upgrade',
  'proxy-connection',
  'te',
  'trailer',
]);

/** Build sanitized upstream headers, stripping hop-by-hop headers that undici fetch rejects. */
const buildProxyHeaders = (reqHeaders: express.Request['headers']): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries(reqHeaders)) {
    if (val !== undefined && !HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      headers[key] = Array.isArray(val) ? val.join(';') : String(val);
    }
  }
  return headers;
};

// Proxy routes to Java Core Service (System of Record)
const forwardToCore = async (req: express.Request, res: express.Response) => {
  let subpath = req.path;
  if (subpath.startsWith('/api/core')) {
    subpath = subpath.replace(/^\/api\/core/, '/api');
  }
  const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const targetUrl = `${getCoreServiceUrl()}${subpath}${queryString}`;
  const isSseStream = subpath === '/api/alerts/stream' || String(req.headers.accept || '').includes('text/event-stream');
  const disconnectAc = isSseStream ? new AbortController() : null;
  if (disconnectAc) {
    req.on('close', () => disconnectAc.abort());
  }

  try {
    const headers = buildProxyHeaders(req.headers);
    if (process.env.SERVICE_TOKEN) {
      headers['x-service-token'] = process.env.SERVICE_TOKEN;
    }

    const fetchOptions: RequestInit = {
      method: req.method,
      headers,
      signal: disconnectAc ? disconnectAc.signal : AbortSignal.timeout(10000),
    };

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body && Object.keys(req.body).length > 0) {
      fetchOptions.body = JSON.stringify(req.body);
      headers['content-type'] = 'application/json';
    }

    const upstreamRes = await fetch(targetUrl, fetchOptions);
    if (req.method === 'DELETE' && /^\/api\/cameras\/[^/]+$/.test(subpath) && upstreamRes.ok) {
      const deletedCamId = subpath.split('/').pop();
      if (deletedCamId) {
        fetch(`${getAiServiceUrl()}/video/analyze/cancel/${encodeURIComponent(deletedCamId)}`, {
          method: 'POST',
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
        fetch(`${getAiServiceUrl()}/sources/${encodeURIComponent(deletedCamId)}`, {
          method: 'DELETE',
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
    }

    res.status(upstreamRes.status);
    upstreamRes.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower !== 'content-encoding' &&
        lower !== 'content-length' &&
        lower !== 'transfer-encoding' &&
        lower !== 'connection'
      ) {
        res.setHeader(key, val);
      }
    });

    const upstreamContentType = String(upstreamRes.headers.get('content-type') || '').toLowerCase();
    if ((isSseStream || upstreamContentType.includes('text/event-stream')) && upstreamRes.body) {
      const nodeStream = Readable.fromWeb(upstreamRes.body as any);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      return nodeStream.pipe(res);
    }

    const data = await upstreamRes.text();
    res.send(data);
  } catch (err: any) {
    if (disconnectAc?.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error('[Gateway forwardToCore error]', redactSecrets(targetUrl), redactSecrets(err?.cause || err?.message || err));
    res.status(503).json({
      status: 'error',
      source: 'gateway-proxy',
      error: 'Core service is currently unreachable.',
      details: redactSecrets(err?.message || 'unreachable'),
      timestamp: Date.now(),
    });
  }
};

app.all([
  '/api/core', '/api/core/*',
  '/api/cameras', '/api/cameras/*',
  '/api/analyses', '/api/analyses/*',
  '/api/zones', '/api/zones/*',
  '/api/alerts', '/api/alerts/*',
  '/api/incidents', '/api/incidents/*',
  '/api/events', '/api/events/*',
  '/api/search', '/api/search/*',
  '/api/demo', '/api/demo/*',
  '/api/audit', '/api/audit/*',
  '/api/auth', '/api/auth/*',
  '/api/vehicles', '/api/vehicles/*',
], forwardToCore);

// Proxy routes to Python AI-Service (YOLO / Vision Analytics, Live Streams & Durable Media)
const forwardToVision = async (req: express.Request, res: express.Response) => {
  const subpath = req.path.startsWith('/api/vision') ? req.path.replace(/^\/api\/vision/, '') : req.path.replace(/^\/api/, '');
  const targetUrl = `${getAiServiceUrl()}${subpath}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`;
  const isMediaRead = subpath.startsWith('/media/') && !subpath.endsWith('/frame') && (req.method === 'GET' || req.method === 'HEAD');
  const isMjpegStream = subpath.startsWith('/stream/') && req.method === 'GET';
  const isBinaryFrameRead = subpath.startsWith('/frame/') && req.method === 'GET';
  const isStreamPipe = isMediaRead || isMjpegStream || isBinaryFrameRead;
  const isMediaUpload = subpath.startsWith('/media/upload') || (subpath === '/sources' && req.method === 'POST');
  const isVideoAnalyze = subpath.includes('/video/analyze');
  const streamAc = isMjpegStream ? new AbortController() : null;
  if (streamAc) {
    req.on('close', () => streamAc.abort());
  }

  try {
    const headers = buildProxyHeaders(req.headers);
    if (process.env.SERVICE_TOKEN) {
      headers['x-service-token'] = process.env.SERVICE_TOKEN;
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const isMultipart = contentType.includes('multipart/form-data');
    const isJsonOrFormUrlEncoded = contentType.includes('application/json') || contentType.includes('application/x-www-form-urlencoded');
    const fetchOptions: RequestInit = {
      method: req.method,
      headers,
      signal: streamAc
        ? streamAc.signal
        : AbortSignal.timeout(isMediaUpload ? 60000 : isVideoAnalyze ? 120000 : isMediaRead ? 120000 : 15000),
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (isMultipart || (!isJsonOrFormUrlEncoded && req.readable)) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (chunks.length > 0) {
          fetchOptions.body = Buffer.concat(chunks);
        }
      } else if (req.body && Object.keys(req.body).length > 0) {
        fetchOptions.body = JSON.stringify(req.body);
        headers['content-type'] = 'application/json';
      }
    }

    const upstreamRes = await fetch(targetUrl, fetchOptions);
    res.status(upstreamRes.status);
    upstreamRes.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (
        lower !== 'content-encoding' &&
        lower !== 'transfer-encoding' &&
        lower !== 'connection' &&
        (isMediaRead || isBinaryFrameRead || lower !== 'content-length')
      ) {
        res.setHeader(key, val);
      }
    });

    if (isStreamPipe) {
      if (req.method === 'HEAD' || !upstreamRes.body) {
        return res.end();
      }
      const nodeStream = Readable.fromWeb(upstreamRes.body as any);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      res.on('close', () => {
        nodeStream.destroy();
      });
      return nodeStream.pipe(res);
    }

    const data = await upstreamRes.text();
    res.send(data);
  } catch (err: any) {
    if (streamAc?.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(503).json({
      status: 'error',
      source: 'gateway-proxy',
      error: isMediaRead || isMediaUpload ? 'Durable media service is currently unreachable.' : 'AI vision service is currently unreachable.',
      details: redactSecrets(err?.message || 'unreachable'),
      timestamp: Date.now(),
    });
  }
};

app.all(['/api/vision/*', '/api/sources', '/api/sources/*'], forwardToVision);

// Rate limiting for key setup: generous in dev/test while still bounding abuse
const keySetupRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: process.env.VITEST || process.env.NODE_ENV === 'test' ? 1000 : 40,
  message: {
    success: false,
    error: 'RATE_LIMIT',
    message: 'Too many key setup attempts. Please wait a few minutes.',
  },
});

// POST /api/ai/set-key - In-app LLM API key registration & verification (strictly in server memory)
app.post('/api/ai/set-key', keySetupRateLimiter, aiAccessControl, async (req, res) => {
  const isLocal = isLoopbackRemoteAddress(req.socket?.remoteAddress || req.ip);

  if (!isLocal) {
    return res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'In-app key setup is restricted to loopback requests.',
    });
  }

  const hadWorkingConnection = Boolean(llmReachable && getEffectiveLLMConfig());
  const { apiKey, provider = 'gemini', baseUrl, model } = req.body || {};
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmedKey) {
    if (!hadWorkingConnection) {
      providerStatus = 'NOT_CONFIGURED';
      llmReachable = false;
      geminiReachable = false;
      llmLastErrorCode = 'NO_API_KEY';
      geminiLastErrorCode = 'NO_API_KEY';
      llmLastErrorMessage = 'API key input was empty.';
    }
    return res.status(400).json({
      success: false,
      error: 'NO_API_KEY',
      providerStatus: 'NOT_CONFIGURED',
      savedToDisk: false,
      message: 'Please paste an API key before connecting.',
    });
  }

  if (trimmedKey.length < 6 || /\s/.test(trimmedKey)) {
    if (!hadWorkingConnection) {
      providerStatus = 'INVALID_KEY';
      llmReachable = false;
      geminiReachable = false;
      llmLastErrorCode = 'INVALID_KEY';
      geminiLastErrorCode = 'INVALID_KEY';
      llmLastErrorMessage = 'API key format is malformed or too short.';
    }
    return res.status(400).json({
      success: false,
      error: 'INVALID_KEY',
      providerStatus: 'INVALID_KEY',
      savedToDisk: false,
      message: 'API key appears malformed (check for truncation or embedded whitespace).',
    });
  }

  const chosenProvider: LLMProviderType =
    provider === 'openai_compatible' || provider === 'anthropic' ? provider : 'gemini';
  const rawModel = typeof model === 'string' && model.trim() ? model.trim() : undefined;
  const chosenModel =
    rawModel && (chosenProvider !== 'gemini' || !isRetiredOrSpecializedGeminiModel(rawModel))
      ? rawModel
      : undefined;
  const chosenBaseUrl = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_BASE_URLS[chosenProvider];

  const reqAc = new AbortController();
  const totalTimer = setTimeout(() => {
    const timeoutErr = new Error(`Key verification timed out after ${Math.round(GEMINI_TOTAL_VERIFY_TIMEOUT_MS / 1000)}s`);
    timeoutErr.name = 'TimeoutError';
    reqAc.abort(timeoutErr);
  }, GEMINI_TOTAL_VERIFY_TIMEOUT_MS);

  const onResClose = () => {
    if (!res.writableEnded) {
      const cancelErr = new Error('Verification cancelled by client');
      cancelErr.name = 'AbortError';
      reqAc.abort(cancelErr);
    }
  };
  res.on('close', onResClose);

  if (!hadWorkingConnection) {
    providerStatus = 'CONFIGURING';
  }
  const verifyStart = Date.now();
  console.log(`[IBVAP Gateway] Received in-memory key setup for provider "${chosenProvider}". Discovering models (max ${GEMINI_DISCOVERY_TIMEOUT_MS}ms) & probing inference (max ${GEMINI_TOTAL_VERIFY_TIMEOUT_MS}ms)...`);

  try {
    const probe = await probeProvider(chosenProvider, trimmedKey, chosenModel, chosenBaseUrl, {
      discoveryTimeoutMs: GEMINI_DISCOVERY_TIMEOUT_MS,
      probeTimeoutMs: GEMINI_PROBE_TIMEOUT_MS,
      totalTimeoutMs: GEMINI_TOTAL_VERIFY_TIMEOUT_MS,
      abortSignal: reqAc.signal,
    });

    if (res.writableEnded) return;

    if (!probe.success) {
      const failStatus: ProviderStatusState = probe.status || 'INFERENCE_FAILED';
      const safeMsg = redactSecrets(probe.error || `Failed to verify ${chosenProvider} credentials.`);
      console.warn(`[IBVAP Gateway] Key verification incomplete in ${Date.now() - verifyStart}ms [${failStatus}]: ${safeMsg}`);
      if (!hadWorkingConnection) {
        llmReachable = false;
        geminiReachable = false;
        providerStatus = failStatus;
        llmLastErrorCode = probe.errorCode || failStatus;
        geminiLastErrorCode = llmLastErrorCode;
        llmLastErrorMessage = safeMsg;
        discoveredGeminiModels = probe.availableModels || [];
      }

      const httpCode = failStatus === 'TIMEOUT' ? 504 : 400;
      return res.status(httpCode).json({
        success: false,
        error: probe.errorCode || failStatus,
        providerStatus: failStatus,
        availableModels: probe.availableModels || [],
        savedToDisk: false,
        message: safeMsg,
      });
    }

    inMemoryApiKey = chosenProvider === 'gemini' ? trimmedKey : null;
    inMemoryLLMConfig = {
      provider: chosenProvider,
      apiKey: trimmedKey,
      baseUrl: chosenBaseUrl,
      model: probe.model,
    };
    activeProvider = chosenProvider;
    activeLLMModel = probe.model;
    activeBaseUrl = chosenBaseUrl;
    llmReachable = true;
    llmLastErrorCode = null;
    llmLastErrorMessage = null;
    providerStatus = 'CONNECTED';
    lastVerifiedAt = Date.now();
    lastInferenceLatencyMs = probe.latencyMs ?? null;
    discoveredGeminiModels = probe.availableModels || [];

    if (chosenProvider === 'gemini') {
      process.env.GEMINI_API_KEY = trimmedKey;
      activeGeminiModel = probe.model;
      geminiReachable = true;
      geminiLastErrorCode = null;
      geminiClient = createGeminiClient(trimmedKey, chosenBaseUrl);
      (geminiClient as any)._apiKey = trimmedKey;
    }

    console.log(`[IBVAP Gateway] Key verification succeeded in ${Date.now() - verifyStart}ms [model=${activeLLMModel}, probe=${lastInferenceLatencyMs}ms].`);
    return res.json({
      success: true,
      provider: activeProvider,
      providerStatus: 'CONNECTED',
      verified: true,
      model: activeLLMModel,
      availableModels: discoveredGeminiModels,
      latencyMs: lastInferenceLatencyMs,
      savedToDisk: false,
      inMemoryOnly: true,
      message: `${chosenProvider} API key verified in memory (must be re-entered after a backend restart).`,
    });
  } catch (err: any) {
    if (res.writableEnded) return;
    const classified = chosenProvider === 'gemini'
      ? classifyGeminiError(err)
      : { status: 'INVALID_KEY' as const, code: 'INVALID_KEY', message: redactSecrets(err?.message || String(err)) };
    if (!hadWorkingConnection) {
      llmReachable = false;
      geminiReachable = false;
      providerStatus = classified.status;
      llmLastErrorCode = classified.code;
      geminiLastErrorCode = classified.code;
      llmLastErrorMessage = classified.message;
    }
    console.warn(`[IBVAP Gateway] In-app key validation failed in ${Date.now() - verifyStart}ms [${classified.status}]:`, classified.message);

    const httpCode = classified.status === 'TIMEOUT' ? 504 : 400;
    return res.status(httpCode).json({
      success: false,
      error: classified.code,
      providerStatus: classified.status,
      savedToDisk: false,
      message: classified.message,
    });
  } finally {
    clearTimeout(totalTimer);
    res.off('close', onResClose);
  }
});

// POST /api/ai/select-model - Switch active verified Gemini model without re-entering the key
app.post('/api/ai/select-model', keySetupRateLimiter, aiAccessControl, async (req, res) => {
  const isLocal = isLoopbackRemoteAddress(req.socket?.remoteAddress || req.ip);
  if (!isLocal) {
    return res.status(403).json({ success: false, error: 'FORBIDDEN' });
  }

  const effective = getEffectiveLLMConfig();
  if (!effective) {
    return res.status(400).json({
      success: false,
      error: 'NO_API_KEY',
      providerStatus: 'NOT_CONFIGURED',
      message: 'Configure an API key before selecting a model.',
    });
  }

  const chosenModel = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
  if (!chosenModel) {
    return res.status(400).json({
      success: false,
      error: 'MODEL_UNAVAILABLE',
      providerStatus: 'MODEL_UNAVAILABLE',
      message: 'No model ID provided.',
    });
  }

  const reqAc = new AbortController();
  const totalTimer = setTimeout(() => {
    const timeoutErr = new Error(`Model verification timed out after ${Math.round(GEMINI_TOTAL_VERIFY_TIMEOUT_MS / 1000)}s`);
    timeoutErr.name = 'TimeoutError';
    reqAc.abort(timeoutErr);
  }, GEMINI_TOTAL_VERIFY_TIMEOUT_MS);
  const onResClose = () => {
    if (!res.writableEnded) reqAc.abort(new Error('Client disconnected'));
  };
  res.on('close', onResClose);

  const prevStatus = providerStatus;
  const prevReachable = llmReachable;
  providerStatus = 'CONFIGURING';
  try {
    const probe = await probeProvider(effective.provider, effective.apiKey, chosenModel, effective.baseUrl, {
      discoveryTimeoutMs: GEMINI_DISCOVERY_TIMEOUT_MS,
      probeTimeoutMs: GEMINI_PROBE_TIMEOUT_MS,
      totalTimeoutMs: GEMINI_TOTAL_VERIFY_TIMEOUT_MS,
      abortSignal: reqAc.signal,
    });
    if (res.writableEnded) return;
    if (!probe.success) {
      providerStatus = probe.status || 'MODEL_UNAVAILABLE';
      llmLastErrorCode = probe.errorCode || providerStatus;
      llmLastErrorMessage = redactSecrets(probe.error || 'Model probe failed.');
      llmReachable = false;
      geminiReachable = false;
      const httpCode = providerStatus === 'TIMEOUT' ? 504 : 400;
      return res.status(httpCode).json({
        success: false,
        error: llmLastErrorCode,
        providerStatus,
        availableModels: probe.availableModels || discoveredGeminiModels,
        message: llmLastErrorMessage,
      });
    }

    if (inMemoryLLMConfig) {
      inMemoryLLMConfig = { ...inMemoryLLMConfig, model: probe.model };
    }
    activeLLMModel = probe.model;
    if (effective.provider === 'gemini') {
      activeGeminiModel = probe.model;
      geminiReachable = true;
      geminiLastErrorCode = null;
    }
    llmReachable = true;
    llmLastErrorCode = null;
    llmLastErrorMessage = null;
    providerStatus = 'CONNECTED';
    lastVerifiedAt = Date.now();
    lastInferenceLatencyMs = probe.latencyMs ?? null;
    if (probe.availableModels) {
      discoveredGeminiModels = probe.availableModels;
    }

    return res.json({
      success: true,
      provider: activeProvider,
      providerStatus: 'CONNECTED',
      model: activeLLMModel,
      latencyMs: lastInferenceLatencyMs,
      availableModels: discoveredGeminiModels,
    });
  } catch (err: any) {
    if (res.writableEnded) return;
    const classified = classifyGeminiError(err);
    providerStatus = prevReachable ? prevStatus : classified.status;
    return res.status(classified.status === 'TIMEOUT' ? 504 : 400).json({
      success: false,
      error: classified.code,
      providerStatus: classified.status,
      message: classified.message,
    });
  } finally {
    clearTimeout(totalTimer);
    res.off('close', onResClose);
  }
});

// POST /api/ai/remove-key - Disconnect and remove active in-memory key
app.post('/api/ai/remove-key', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || '';
  const isLocal =
    ip.includes('127.0.0.1') ||
    ip === '::1' ||
    ip.includes('::ffff:127.0.0.1') ||
    req.hostname === 'localhost';

  if (!isLocal) {
    return res.status(403).json({ success: false, error: 'FORBIDDEN' });
  }

  inMemoryApiKey = null;
  inMemoryLLMConfig = null;
  delete process.env.GEMINI_API_KEY;
  delete process.env.LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  geminiClient = null;
  geminiReachable = false;
  llmReachable = false;
  providerStatus = 'NOT_CONFIGURED';
  discoveredGeminiModels = [];
  lastVerifiedAt = null;
  lastInferenceLatencyMs = null;
  geminiLastErrorCode = 'NO_API_KEY';
  llmLastErrorCode = 'NO_API_KEY';
  llmLastErrorMessage = null;

  await verifyAndSelectLLM();
  return res.json({
    success: true,
    providerStatus: 'NOT_CONFIGURED',
    message: 'API key cleared from server memory. Switched to offline mode.',
  });
});

async function fetchAiServiceFrameAtTimestamp(
  clipHash: string | undefined,
  targetSec: number
): Promise<{ frameBase64: string; actualTimeSec: number; durationSec?: number } | null> {
  if (!clipHash || !/^[a-f0-9]{16}$/i.test(clipHash) || !Number.isFinite(targetSec)) {
    return null;
  }
  try {
    const res = await fetch(
      `${getAiServiceUrl()}/media/${encodeURIComponent(clipHash)}/frame?t=${encodeURIComponent(targetSec.toFixed(2))}`,
      { signal: AbortSignal.timeout(3500) }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as any;
    if (typeof json?.frameBase64 === 'string' && typeof json?.actualTimeSec === 'number') {
      return {
        frameBase64: json.frameBase64,
        actualTimeSec: json.actualTimeSec,
        durationSec: typeof json.durationSec === 'number' ? json.durationSec : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// POST /api/ai/chat and /api/chat - Conversational interactive surveillance assistant
app.post(
  ['/api/ai/chat', '/api/chat'],
  aiRateLimiter,
  aiAccessControl,
  frameJsonParser,
  async (req, res) => {
    // 1. Zod Body Validation
    const parsed = chatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid request body.',
        details: parsed.error.flatten().fieldErrors,
        source: 'fallback',
        reason: 'validation error',
      });
    }

    const {
      message,
      history,
      frameBase64,
      motionFrameBase64,
      attachedCrop,
      attachedTrackId,
      context,
      cameraId,
      analysisId,
      clipHash,
      cameraName,
      currentTime,
      requestedTimestampSec: explicitRequestedTs,
      queryIntent: explicitQueryIntent,
      sampledFrames: clientSampledFrames,
      stream,
    } = parsed.data;

    const clientFrameTimestampSec =
      typeof currentTime === 'number' && Number.isFinite(currentTime)
        ? Number(currentTime.toFixed(2))
        : typeof context?.videoTime === 'number' && Number.isFinite(context.videoTime)
          ? Number(context.videoTime.toFixed(2))
          : null;

    const isStreamRequested = req.query.stream === 'true' || stream === true;
    const queryClass = classifyCopilotQuery(message);
    const requestedTimestampSec =
      typeof explicitRequestedTs === 'number' && Number.isFinite(explicitRequestedTs)
        ? Number(explicitRequestedTs.toFixed(2))
        : queryClass.requestedTimestampSec;
    const queryIntent =
      requestedTimestampSec !== null
        ? 'timestamp'
        : queryClass.intent !== 'general_telemetry'
          ? queryClass.intent
          : (explicitQueryIntent as any) || queryClass.intent;

    let enrichedContext: any;
    try {
      enrichedContext = await enrichTelemetryContext(context, {
        cameraId,
        analysisId,
        clipHash,
      });
    } catch (ctxErr: any) {
      if (ctxErr instanceof AnalysisContextError) {
        return res.status(ctxErr.statusCode).json({
          error: ctxErr.code,
          message: ctxErr.message,
          source: 'validation',
          timestamp: Date.now(),
        });
      }
      return res.status(503).json({
        error: 'CONTEXT_ENRICHMENT_FAILED',
        message: ctxErr?.message || 'Failed to load authoritative analysis context.',
        source: 'validation',
        timestamp: Date.now(),
      });
    }

    const authRun = getAuthoritativeAnalysis(enrichedContext);
    const framesList = authRun?.frames || enrichedContext.frames || [];
    const maxFrameTs = Array.isArray(framesList)
      ? framesList.reduce(
          (mx: number, f: any) => (typeof f?.timestamp === 'number' && f.timestamp > mx ? f.timestamp : mx),
          0
        )
      : 0;
    const clipDurationSec = authRun?.durationSec && authRun.durationSec > 0 ? authRun.durationSec : maxFrameTs;

    const respondImmediateValidation = (text: string, reasonCode: string, reqTs: number | null) => {
      if (isStreamRequested) {
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');
          if (typeof (res as any).flushHeaders === 'function') (res as any).flushHeaders();
        }
        if (!res.writableEnded) {
          res.write(
            `data: ${JSON.stringify({
              text,
              done: true,
              source: 'validation',
              reason: reasonCode,
              requestedTimestampSec: reqTs,
              frameTimestampSec: null,
              providerStatus,
            })}\n\n`
          );
          res.end();
        }
        return;
      }
      return res.json({
        text,
        source: 'validation',
        reason: reasonCode,
        requestedTimestampSec: reqTs,
        frameTimestampSec: null,
        providerStatus,
        timestamp: Date.now(),
      });
    };

    let effectiveFrameBase64: string | undefined = frameBase64;
    let effectiveMotionFrameBase64: string | undefined = motionFrameBase64;
    let effectiveFrameTimestampSec: number | null = clientFrameTimestampSec;
    let telemetryTimestampSec: number | null = clientFrameTimestampSec;
    let effectiveSampledFrames: Array<{ timestampSec: number; frameBase64: string }> = [];

    if (queryIntent === 'timestamp' && requestedTimestampSec !== null) {
      // 1. Validate requested timestamp against clip bounds cleanly
      if (requestedTimestampSec < 0 || (clipDurationSec > 0 && requestedTimestampSec > clipDurationSec + 0.5)) {
        const rangeLabel = clipDurationSec > 0 ? ` (0.0s–${clipDurationSec.toFixed(1)}s)` : '';
        return respondImmediateValidation(
          `Requested timestamp ${requestedTimestampSec.toFixed(1)}s is outside the active clip duration${rangeLabel} on ${cameraName || authRun?.cameraName || 'this camera'} and could not be analyzed. Please ask for a timestamp within the recorded clip.`,
          'TIMESTAMP_OUT_OF_RANGE',
          requestedTimestampSec
        );
      }

      // 2. Enforce alignment between supplied image and requested timestamp; NEVER keep a mismatched live playback frame (e.g. 16.2s for 10s query)
      const isSuppliedFrameAligned =
        Boolean(frameBase64) &&
        clientFrameTimestampSec !== null &&
        Math.abs(clientFrameTimestampSec - requestedTimestampSec) <= 0.65;

      if (isSuppliedFrameAligned) {
        effectiveFrameBase64 = frameBase64;
        effectiveFrameTimestampSec = clientFrameTimestampSec;
      } else {
        effectiveFrameBase64 = undefined;
        effectiveMotionFrameBase64 = undefined;
        effectiveFrameTimestampSec = null;

        const targetHash = authRun?.clipHash || clipHash;
        const extracted = await fetchAiServiceFrameAtTimestamp(targetHash, requestedTimestampSec);
        if (extracted && Math.abs(extracted.actualTimeSec - requestedTimestampSec) <= 1.25) {
          effectiveFrameBase64 = extracted.frameBase64;
          effectiveFrameTimestampSec = Number(extracted.actualTimeSec.toFixed(2));
        }
      }

      // 3. Time-aligned stored frame detections (never stale entities from 16.2s!)
      const frameTol = framesList.length >= 15 ? 1.0 : 2.5;
      const alignedTargetTs = effectiveFrameTimestampSec ?? requestedTimestampSec;
      const nearestTel = findNearestTimelineFrame(framesList, alignedTargetTs, frameTol);

      if (!effectiveFrameBase64 && !nearestTel) {
        return respondImmediateValidation(
          `Requested timestamp ${requestedTimestampSec.toFixed(1)}s could not be analyzed because neither a decoded frame nor a stored analysis sample was available near that time.`,
          'TIMESTAMP_FRAME_UNAVAILABLE',
          requestedTimestampSec
        );
      }

      if (nearestTel) {
        enrichedContext.entities = Array.isArray(nearestTel.frame.objects) ? nearestTel.frame.objects : [];
        telemetryTimestampSec = Number((nearestTel.frame.timestamp ?? alignedTargetTs).toFixed(2));
        enrichedContext.videoTime = effectiveFrameTimestampSec ?? telemetryTimestampSec;
      } else {
        enrichedContext.entities = [];
        telemetryTimestampSec = effectiveFrameTimestampSec;
        enrichedContext.videoTime = effectiveFrameTimestampSec ?? requestedTimestampSec;
      }
    } else if (queryIntent === 'follow_up_correction') {
      // Do not attach random live frame or regenerate unrelated counts on generic follow-up correction
      effectiveFrameBase64 = undefined;
      effectiveMotionFrameBase64 = undefined;
      effectiveFrameTimestampSec = null;
    } else if (queryIntent === 'whole_clip') {
      enrichedContext.includeTimelineDigest = true;
      if (Array.isArray(clientSampledFrames) && clientSampledFrames.length > 0) {
        effectiveSampledFrames = clientSampledFrames;
        effectiveFrameBase64 = undefined;
        effectiveMotionFrameBase64 = undefined;
        effectiveFrameTimestampSec = null;
      }
    } else if (queryIntent === 'current_frame' || effectiveFrameBase64) {
      // Align current-frame telemetry to frozen snapshot timestamp when stored frames exist
      if (clientFrameTimestampSec !== null) {
        enrichedContext.videoTime = clientFrameTimestampSec;
        if (framesList.length > 0) {
          const nearestCurrent = findNearestTimelineFrame(framesList, clientFrameTimestampSec, 0.8);
          if (nearestCurrent && Array.isArray(nearestCurrent.frame.objects) && nearestCurrent.frame.objects.length > 0) {
            enrichedContext.entities = nearestCurrent.frame.objects;
            telemetryTimestampSec = Number((nearestCurrent.frame.timestamp ?? clientFrameTimestampSec).toFixed(2));
          }
        }
      }
    }

    const validClipTrackIds = new Set<number>();
    if (Array.isArray(framesList)) {
      for (const f of framesList) {
        for (const o of f?.objects || []) {
          if (typeof o?.id === 'number') validClipTrackIds.add(o.id);
        }
      }
    }
    const frameTrackIds = new Set<number>();
    for (const o of enrichedContext?.entities || []) {
      if (typeof o?.id === 'number') frameTrackIds.add(o.id);
    }

    const images: ChatImageInput[] = [];
    if (effectiveSampledFrames.length > 0) {
      effectiveSampledFrames.forEach((sf, idx) => {
        if (sf?.frameBase64) {
          images.push({
            dataBase64: sf.frameBase64.replace(/^data:image\/\w+;base64,/, ''),
            mimeType: 'image/jpeg',
            caption: `[Representative sampled frame #${idx + 1} at ${sf.timestampSec.toFixed(1)}s of ${clipDurationSec.toFixed(1)}s clip]`,
          });
        }
      });
    } else {
      if (effectiveMotionFrameBase64) {
        images.push({
          dataBase64: effectiveMotionFrameBase64.replace(/^data:image\/\w+;base64,/, ''),
          mimeType: 'image/jpeg',
          caption: '[Preceding video frame captured ~1.0s earlier for motion comparison]',
        });
      }
      if (effectiveFrameBase64) {
        const tsLabel = effectiveFrameTimestampSec !== null ? `${effectiveFrameTimestampSec.toFixed(1)}s` : 'current playback time';
        images.push({
          dataBase64: effectiveFrameBase64.replace(/^data:image\/\w+;base64,/, ''),
          mimeType: 'image/jpeg',
          caption: `[Single camera still frame at playback timestamp ${tsLabel}]`,
        });
      }
      if (attachedCrop) {
        images.push({
          dataBase64: attachedCrop.replace(/^data:image\/\w+;base64,/, ''),
          mimeType: 'image/jpeg',
          caption: `[Target optical crop for Track #${attachedTrackId || 'selected'}]`,
        });
      }
    }

    const hasStillFrame = images.length > 0;
    const sampledTimestampsSec =
      effectiveSampledFrames.length > 0 ? effectiveSampledFrames.map((s) => Number(s.timestampSec.toFixed(2))) : undefined;
    const reportedFrameTs =
      effectiveSampledFrames.length > 1
        ? null
        : effectiveFrameBase64 || attachedCrop
          ? effectiveFrameTimestampSec
          : null;
    const frameTimeLabel =
      effectiveFrameTimestampSec !== null ? `${effectiveFrameTimestampSec.toFixed(1)}s` : 'current playback time';
    const verifiedIdsList =
      frameTrackIds.size > 0 ? Array.from(frameTrackIds).map((id) => `#${id}`).join(', ') : 'none at this timestamp';

    let scopeGuidance = '';
    if (queryIntent === 'follow_up_correction') {
      scopeGuidance =
        `FOLLOW-UP CORRECTION RULE: The operator is reporting a correction or inaccuracy ("${sanitizeTelemetryString(message, 140)}"). Explicitly acknowledge that the earlier response may have been inaccurate or mismatched against the clip or their view, ask which specific timestamp, visible count, license plate, or track needs clarification, and DO NOT invent or generate an unrelated fresh frame description or new count.`;
    } else if (queryIntent === 'whole_clip') {
      scopeGuidance = hasStillFrame
        ? `WHOLE-CLIP VISUAL SCOPE & HONESTY: You received ${images.length} representative sampled frame(s) [${(sampledTimestampsSec || [effectiveFrameTimestampSec ?? 0]).map((t) => `${t}s`).join(', ')}] from a ${clipDurationSec.toFixed(1)}s video; you did NOT inspect continuous video playback, and a single still frame never depicts the full ${clipDurationSec.toFixed(1)}s video. Report full-clip unique vehicle, pedestrian, class, and plate totals strictly from authoritativeRun in PostgreSQL.`
        : `WHOLE-CLIP TELEMETRY SCOPE: No video image was attached. Report full-clip counts, class breakdowns, plates, and timeline behavior strictly from authoritativeRun in PostgreSQL. Never claim direct visual inspection of continuous video.`;
    } else if (hasStillFrame) {
      scopeGuidance = `VISUAL SCOPE & HONESTY: You are inspecting a single still camera frame captured at playback timestamp ${frameTimeLabel}${effectiveMotionFrameBase64 ? ' (plus a ~1s preceding motion frame)' : ''}${attachedCrop ? ` (plus cropped target Track #${attachedTrackId || 'selected'})` : ''}. You did NOT inspect the full video file. Always distinguish visible objects in this single still frame at ${frameTimeLabel} from full-clip PostgreSQL authoritativeRun totals.`;
    } else {
      scopeGuidance = `VISUAL SCOPE & HONESTY: No camera frame image was supplied in this request. Rely strictly on the stored database/tracker telemetry below and do not claim direct visual inspection of video or frames.`;
    }

    const structureInstruction =
      queryIntent === 'follow_up_correction'
        ? `Respond in 2-3 clear sentences acknowledging the operator's correction and asking for clarification on what specifically needs review.`
        : `Structure your response clearly separating:\n**Visual observation:** What you directly observe ONLY in the supplied frame(s)${hasStillFrame ? ` at ${frameTimeLabel}` : ' (or state "No image supplied" if text-only)'}.\n**Recorded analysis:** Authoritative counts, classes, plates, and time-aligned tracks strictly from PostgreSQL authoritativeRun.\n**Discrepancy:** Any difference between visual observation and recorded telemetry (or "None observed" / note why a still frame differs from full-clip unique totals).\nOnly cite Track #IDs present in verifiedTrackIdsAtTimestamp (${verifiedIdsList}). Never invent, guess, or extrapolate track IDs or override stored PostgreSQL totals.`;

    const compactTelemetry = buildCompactTelemetryBlock(enrichedContext, cameraName);
    const systemInstruction = `You are a forensic surveillance analyst assistant. Count or describe only what you can directly observe in the supplied image(s) and compare against stored PostgreSQL telemetry. ${structureInstruction}

${scopeGuidance}

SURVEILLANCE TELEMETRY CONTEXT:
${compactTelemetry}`;

    const failoverList = getFailoverChain();
    let lastOnlineFailure: {
      status: Exclude<ProviderStatusState, 'NOT_CONFIGURED' | 'CONFIGURING' | 'CONNECTED'>;
      code: string;
      message: string;
      latencyMs: number;
    } | null = null;

    if (failoverList.length > 0) {
      const normalizedHistory: ChatHistoryMessage[] = history
        .filter((h) => h.sender !== 'system' && Boolean(h.text && h.text.trim()))
        .map((h) => ({
          sender: h.sender === 'ai' || h.sender === 'system' ? 'assistant' : h.sender,
          text: h.text,
        }));

      const chatOptions: UnifiedChatOptions = {
        message: message || 'Please analyze this surveillance scene.',
        history: normalizedHistory,
        systemInstruction,
        images,
        temperature: 0.2,
      };

      for (let i = 0; i < failoverList.length; i++) {
        const provConfig = failoverList[i];
        const requestStartMs = Date.now();
        try {
          if (isStreamRequested) {
            let chunksSent = 0;
            let accumulatedStreamText = '';
            try {
              await executeUnifiedStreamChat(provConfig, chatOptions, {
                onChunk: (chunkText) => {
                  if (!res.headersSent) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    if (typeof (res as any).flushHeaders === 'function') {
                      (res as any).flushHeaders();
                    }
                  }
                  chunksSent++;
                  accumulatedStreamText += chunkText;
                  if (!res.writableEnded) {
                    res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
                  }
                },
                onDone: (doneMeta) => {
                  const totalLatency = doneMeta.latencyMs ?? Math.max(1, Date.now() - requestStartMs);
                  llmReachable = true;
                  geminiReachable = doneMeta.provider === 'gemini' ? true : geminiReachable;
                  providerStatus = 'CONNECTED';
                  llmLastErrorCode = null;
                  geminiLastErrorCode = null;
                  llmLastErrorMessage = null;
                  lastVerifiedAt = Date.now();
                  lastInferenceLatencyMs = totalLatency;

                  const trackAudit = verifyCopilotTrackReferences(
                    accumulatedStreamText,
                    frameTrackIds,
                    validClipTrackIds
                  );
                  if (trackAudit.unverifiedTrackIds.length > 0 && !res.writableEnded) {
                    const warnNote = `\n\n_Grounding note: Cited Track ${trackAudit.unverifiedTrackIds.map((id) => `#${id}`).join(', ')} is not verified in the stored analysis._`;
                    res.write(`data: ${JSON.stringify({ text: warnNote })}\n\n`);
                  }

                  if (!res.headersSent) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                  }
                  if (!res.writableEnded) {
                    res.write(
                      `data: ${JSON.stringify({
                        done: true,
                        model: doneMeta.model,
                        provider: doneMeta.provider,
                        source: doneMeta.source,
                        visionUsed: doneMeta.visionUsed,
                        latencyMs: totalLatency,
                        frameTimestampSec: reportedFrameTs,
                        requestedTimestampSec,
                        telemetryTimestampSec,
                        sampledTimestampsSec,
                        unverifiedTrackIds: trackAudit.unverifiedTrackIds,
                        providerStatus: 'CONNECTED',
                      })}\n\n`
                    );
                    res.end();
                  }
                },
                onError: (err) => {
                  const provLabel = provConfig.provider === 'gemini' ? 'Gemini' : provConfig.provider;
                  const classified = classifyGeminiError(err, provLabel);
                  const failLatency = Math.max(1, Date.now() - requestStartMs);
                  if (!lastOnlineFailure || provConfig.provider === activeProvider) {
                    lastOnlineFailure = { ...classified, latencyMs: failLatency };
                  }
                  console.warn(`[IBVAP /api/ai/chat] Streaming error on provider ${provConfig.provider} [${classified.status}]:`, classified.message);
                  if (chunksSent === 0 && i < failoverList.length - 1) {
                    return; // Try next fallback provider
                  }
                  if (provConfig.provider === activeProvider || i === 0) {
                    llmReachable = false;
                    if (provConfig.provider === 'gemini') geminiReachable = false;
                    providerStatus = classified.status;
                    llmLastErrorCode = classified.code;
                    geminiLastErrorCode = classified.code;
                    llmLastErrorMessage = classified.message;
                  }

                  const effectiveFailure = lastOnlineFailure || { ...classified, latencyMs: failLatency };

                  if (!res.headersSent) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                  }
                  if (!res.writableEnded) {
                    const fallbackText = computeOfflineTrackerFallback(enrichedContext, message, cameraName);
                    res.write(
                      `data: ${JSON.stringify({
                        text: fallbackText,
                        done: true,
                        source: 'fallback',
                        reason: effectiveFailure.code,
                        failureCategory: effectiveFailure.status,
                        errorMessage: effectiveFailure.message,
                        providerStatus: effectiveFailure.status,
                        latencyMs: effectiveFailure.latencyMs,
                        frameTimestampSec: reportedFrameTs,
                        requestedTimestampSec,
                        telemetryTimestampSec,
                      })}\n\n`
                    );
                    res.end();
                  }
                },
              });
            } catch (streamErr: any) {
              const provLabel = provConfig.provider === 'gemini' ? 'Gemini' : provConfig.provider;
              const classified = classifyGeminiError(streamErr, provLabel);
              if (!lastOnlineFailure || provConfig.provider === activeProvider) {
                lastOnlineFailure = { ...classified, latencyMs: Math.max(1, Date.now() - requestStartMs) };
              }
              console.warn(`[IBVAP /api/ai/chat] Stream call failed for ${provConfig.provider} [${classified.status}]:`, classified.message);
            }

            if (res.writableEnded || chunksSent > 0) {
              return;
            }
          } else {
            const result = await executeUnifiedChat(provConfig, chatOptions);
            if (result && result.text) {
              const totalLatency = result.latencyMs ?? Math.max(1, Date.now() - requestStartMs);
              llmReachable = true;
              geminiReachable = result.provider === 'gemini' ? true : geminiReachable;
              providerStatus = 'CONNECTED';
              llmLastErrorCode = null;
              geminiLastErrorCode = null;
              llmLastErrorMessage = null;
              lastVerifiedAt = Date.now();
              lastInferenceLatencyMs = totalLatency;

              const trackAudit = verifyCopilotTrackReferences(result.text, frameTrackIds, validClipTrackIds);
              const finalText =
                trackAudit.unverifiedTrackIds.length > 0
                  ? `${result.text}\n\n_Grounding note: Cited Track ${trackAudit.unverifiedTrackIds.map((id) => `#${id}`).join(', ')} is not verified in the stored analysis._`
                  : result.text;

              return res.json({
                text: finalText,
                source: result.source,
                provider: result.provider,
                model: result.model,
                visionUsed: result.visionUsed,
                latencyMs: totalLatency,
                frameTimestampSec: reportedFrameTs,
                requestedTimestampSec,
                telemetryTimestampSec,
                sampledTimestampsSec,
                unverifiedTrackIds: trackAudit.unverifiedTrackIds,
                providerStatus: 'CONNECTED',
                timestamp: Date.now(),
              });
            }
          }
        } catch (provErr: any) {
          const provLabel = provConfig.provider === 'gemini' ? 'Gemini' : provConfig.provider;
          const classified = classifyGeminiError(provErr, provLabel);
          const failLatency = Math.max(1, Date.now() - requestStartMs);
          if (!lastOnlineFailure || provConfig.provider === activeProvider) {
            lastOnlineFailure = { ...classified, latencyMs: failLatency };
            llmReachable = false;
            if (provConfig.provider === 'gemini') geminiReachable = false;
            providerStatus = classified.status;
            llmLastErrorCode = classified.code;
            geminiLastErrorCode = classified.code;
            llmLastErrorMessage = classified.message;
          }
          console.warn(`[IBVAP /api/ai/chat] Provider ${provConfig.provider} failed [${classified.status}]:`, classified.message);
          if (res.writableEnded) return;
        }
      }
    }

    // Offline (no key or all providers failed): minimal honest tracker-only fallback
    const fallbackText = computeOfflineTrackerFallback(enrichedContext, message, cameraName);
    const reasonCode = lastOnlineFailure?.code || llmLastErrorCode || geminiLastErrorCode || 'NO_API_KEY';
    const failureCategory =
      lastOnlineFailure?.status ||
      (getEffectiveLLMConfig() ? (providerStatus === 'CONNECTED' ? 'INFERENCE_FAILED' : providerStatus) : 'NOT_CONFIGURED');
    const errorMessage = lastOnlineFailure?.message || llmLastErrorMessage || undefined;

    if (isStreamRequested) {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        if (typeof (res as any).flushHeaders === 'function') {
          (res as any).flushHeaders();
        }
      }
      if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            text: fallbackText,
            done: true,
            source: 'fallback',
            reason: reasonCode,
            failureCategory,
            errorMessage,
            providerStatus: failureCategory,
            latencyMs: lastOnlineFailure?.latencyMs,
            frameTimestampSec: reportedFrameTs,
            requestedTimestampSec,
            telemetryTimestampSec,
          })}\n\n`
        );
        res.end();
      }
      return;
    }

    if (!res.headersSent && !res.writableEnded) {
      return res.json({
        text: fallbackText,
        source: 'fallback',
        reason: reasonCode,
        failureCategory,
        errorMessage,
        providerStatus: failureCategory,
        latencyMs: lastOnlineFailure?.latencyMs,
        frameTimestampSec: reportedFrameTs,
        requestedTimestampSec,
        telemetryTimestampSec,
        timestamp: Date.now(),
      });
    }
  }
);

// POST /api/ai/explain-scene - Dedicated scene explanation with image
app.post(
  '/api/ai/explain-scene',
  aiRateLimiter,
  aiAccessControl,
  frameJsonParser,
  async (req, res) => {
    // 1. Zod Body Validation
    const parsed = explainSceneRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid request body.',
        details: parsed.error.flatten().fieldErrors,
        source: 'fallback',
        reason: 'validation error',
      });
    }

    const { frameBase64, camera, entities, alerts } = parsed.data;
    const failoverList = getFailoverChain();

    if (failoverList.length > 0 && frameBase64) {
      try {
        const cleanBase64 = frameBase64.replace(/^data:image\/\w+;base64,/, '');
        const safeCamName = sanitizeTelemetryString(camera?.name || 'CCTV Feed', 60);
        const prompt = `Perform a forensic visual explanation of this surveillance frame snapshot from camera "${safeCamName}".
Identify visible persons, vehicles, spatial positioning relative to perimeters, and evaluate whether any suspicious activities or safety concerns are visible.
Structure your answer into:
1. Executive Summary
2. Detected Entities & Visual Appearance
3. Spatial & Behavioral Observations
4. Security & Risk Assessment`;

        for (const provConfig of failoverList) {
          try {
            const result = await executeUnifiedChat(provConfig, {
              message: prompt,
              images: [{ dataBase64: cleanBase64, mimeType: 'image/jpeg' }],
              temperature: 0.2,
            });

            if (result && result.text) {
              return res.json({
                text: result.text,
                source: result.source,
                provider: result.provider,
                model: result.model,
                visionUsed: result.visionUsed,
                timestamp: Date.now(),
              });
            }
          } catch (provErr: any) {
            console.warn(`[IBVAP /api/ai/explain-scene] Provider ${provConfig.provider} failed:`, provErr?.message || provErr);
          }
        }
      } catch (err: any) {
        console.error('[IBVAP /api/ai/explain-scene] Failed calling LLM:', err?.message || err);
      }
    }

    let enrichedExplainContext: any = { cameras: camera ? [camera] : [], alerts, entities };
    try {
      enrichedExplainContext = await enrichTelemetryContext(
        { cameraId: camera?.id, cameras: camera ? [camera] : [], alerts, entities },
        { cameraId: camera?.id }
      );
    } catch {
      // Fall back cleanly to unavailable message if Core Service cannot validate
    }

    const fallback = generateGroundedFallbackResponse(
      'explain scene',
      enrichedExplainContext,
      camera?.name
    );
    return res.json({
      text: fallback,
      source: 'fallback',
      reason: llmLastErrorCode || geminiLastErrorCode || 'NO_API_KEY',
      timestamp: Date.now(),
    });
  }
);

// Helper: Levenshtein distance for optical OCR edit distance verification
export function levenshteinDistance(a: string, b: string): number {
  const al = a.length;
  const bl = b.length;
  if (!al) return bl;
  if (!bl) return al;
  const dp: number[][] = Array.from({ length: al + 1 }, () => Array(bl + 1).fill(0));
  for (let i = 0; i <= al; i++) dp[i][0] = i;
  for (let j = 0; j <= bl; j++) dp[0][j] = j;
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[al][bl];
}

const VALID_INDIAN_STATES = new Set([
  'AN', 'AP', 'AR', 'AS', 'BR', 'CG', 'CH', 'DD', 'DL', 'DN', 'DNH', 'GA',
  'GJ', 'HP', 'HR', 'JH', 'JK', 'KA', 'KL', 'LA', 'LD', 'MH', 'ML', 'MN',
  'MP', 'MZ', 'NL', 'OD', 'PB', 'PY', 'RJ', 'SK', 'TN', 'TR', 'TS', 'TG',
  'UK', 'UP', 'WB',
]);

const DIGIT_TO_LETTER: Record<string, string> = {
  '0': 'O',
  '1': 'I',
  '2': 'Z',
  '5': 'S',
  '8': 'B',
};

const LETTER_TO_DIGIT: Record<string, string> = {
  'O': '0',
  'I': '1',
  'Z': '2',
  'S': '5',
  'B': '8',
};

const STANDARD_PLATE_REGEX = /^([A-Z]{2})([0-9]{1,2})([A-Z]{1,3})([0-9]{1,4})$/;

export function positionAwareCorrection(candidate: string): string {
  const text = candidate.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (text.length < 7 || text.length > 11) return text;
  const chars = text.split('');
  const n = chars.length;

  // Bharat series: YY BH NNNN LL (length 9 or 10)
  if (n >= 9 && ['BH', '8H', 'BI', 'B1', '0H'].includes(chars.slice(2, 4).join(''))) {
    const bh = [...chars];
    bh[0] = LETTER_TO_DIGIT[bh[0]] || bh[0];
    bh[1] = LETTER_TO_DIGIT[bh[1]] || bh[1];
    bh[2] = 'B';
    bh[3] = 'H';
    for (let i = 4; i < Math.min(8, n); i++) bh[i] = LETTER_TO_DIGIT[bh[i]] || bh[i];
    for (let i = 8; i < n; i++) bh[i] = DIGIT_TO_LETTER[bh[i]] || bh[i];
    const corr = bh.join('');
    if (/^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/.test(corr)) return corr;
  }

  // Preserve already-valid 3-4 digit registrations and clean 1-2 series clipped fragments (e.g. HR51AZ39) untouched
  const existing = text.match(STANDARD_PLATE_REGEX);
  if (existing && VALID_INDIAN_STATES.has(existing[1]) && (existing[4].length >= 3 || existing[3].length <= 2)) {
    return text;
  }

  // Standard Indian Series prefix: Positions 0 and 1 MUST be letters
  const baseChars = [...chars];
  if (baseChars[0] === '0' && ['L', '1', 'I'].includes(baseChars[1])) {
    baseChars[0] = 'D';
    baseChars[1] = 'L';
  } else {
    baseChars[0] = DIGIT_TO_LETTER[baseChars[0]] || baseChars[0];
    baseChars[1] = DIGIT_TO_LETTER[baseChars[1]] || baseChars[1];
  }

  const prefix = baseChars.slice(0, 2).join('');
  if (!VALID_INDIAN_STATES.has(prefix)) {
    for (const validCode of VALID_INDIAN_STATES) {
      if (validCode[0] === prefix[0] || validCode[1] === prefix[1]) {
        if (
          ('0DO'.includes(prefix[0]) && validCode[0] === 'D') ||
          ('8B'.includes(prefix[0]) && validCode[0] === 'B') ||
          ('1I'.includes(prefix[0]) && ['J', 'I'].includes(validCode[0]))
        ) {
          baseChars[0] = validCode[0];
          baseChars[1] = validCode[1];
          break;
        }
      }
    }
  }

  let bestCandidate: string | null = null;
  let bestScore = -1e9;

  for (const tailLen of [4, 3]) {
    if (n - 2 - tailLen < 2) continue;
    const middleLen = n - 2 - tailLen;
    for (const rtoLen of [2, 1]) {
      const serLen = middleLen - rtoLen;
      if (serLen < 1 || serLen > 3) continue;
      const cand = [...baseChars];
      for (let i = 2; i < 2 + rtoLen; i++) cand[i] = LETTER_TO_DIGIT[cand[i]] || cand[i];
      for (let i = 2 + rtoLen; i < 2 + rtoLen + serLen; i++) cand[i] = DIGIT_TO_LETTER[cand[i]] || cand[i];
      for (let i = n - tailLen; i < n; i++) cand[i] = LETTER_TO_DIGIT[cand[i]] || cand[i];

      const candStr = cand.join('');
      const m = candStr.match(STANDARD_PLATE_REGEX);
      if (m && VALID_INDIAN_STATES.has(m[1])) {
        let edits = 0;
        for (let i = 0; i < n; i++) if (text[i] !== candStr[i]) edits++;
        const score = -edits * 100 + (tailLen === 4 ? 10 : 0) + (rtoLen === 2 ? 2 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = candStr;
        }
      }
    }
  }

  if (bestCandidate !== null) return bestCandidate;

  const fallback = [...baseChars];
  for (let i = Math.max(2, n - 4); i < n; i++) {
    fallback[i] = LETTER_TO_DIGIT[fallback[i]] || fallback[i];
  }
  return fallback.join('');
}

export function validateStrictIndianPlate(plateText: string): {
  isValid: boolean;
  formatType: 'standard' | 'bharat' | 'invalid';
} {
  const clean = (plateText || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean || clean.length < 7 || clean.length > 11) {
    return { isValid: false, formatType: 'invalid' };
  }
  if (/^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/.test(clean)) {
    return { isValid: true, formatType: 'bharat' };
  }
  const m = clean.match(STANDARD_PLATE_REGEX);
  if (m && VALID_INDIAN_STATES.has(m[1])) {
    // Require 3-4 trailing serial digits for strict automated confirmation
    if (m[4].length >= 3 && Number(m[2]) > 0) {
      return { isValid: true, formatType: 'standard' };
    }
  }
  return { isValid: false, formatType: 'invalid' };
}

// Curated mock vehicle database: Only lookup against pre-existing records.
// Under NO circumstances generate, hallucinate, or mock a registration dossier for an unknown plate.
let MOCK_REGISTRY_DATABASE: Record<string, any> = {
  'DL01AB1234': {
    registeredOwner: 'Simulated Citizen 01 (Test)',
    vehicleMake: 'Hyundai',
    vehicleModel: 'Creta SX',
    registrationStatus: 'Valid',
  },
  'MH12AB4029': {
    registeredOwner: 'Simulated Citizen 02 (Test)',
    vehicleMake: 'Toyota',
    vehicleModel: 'Innova Crysta',
    registrationStatus: 'Valid',
  },
  'DL01CZ9876': {
    registeredOwner: 'Simulated Citizen 03 (Test)',
    vehicleMake: 'Tata',
    vehicleModel: 'Nexon EV',
    registrationStatus: 'Valid',
  },
  'UP32EV8812': {
    registeredOwner: 'Simulated Citizen 04 (Test)',
    vehicleMake: 'Mahindra',
    vehicleModel: 'Scorpio-N',
    registrationStatus: 'Watchlist Flagged',
  },
  '22BH1234AB': {
    registeredOwner: 'Simulated Fleet Logistics (Govt Test)',
    vehicleMake: 'Volvo',
    vehicleModel: 'FH16 Heavy Hauler',
    registrationStatus: 'Valid',
  },
};

try {
  const seededFile = path.resolve(__dirname, 'seededDemoRegistry.json');
  if (fs.existsSync(seededFile)) {
    const seeded = JSON.parse(fs.readFileSync(seededFile, 'utf8'));
    MOCK_REGISTRY_DATABASE = { ...MOCK_REGISTRY_DATABASE, ...seeded };
  }
} catch {
  // fallback
}

// POST /api/anpr/ai-read - Assisted optical plate reading using server-side Gemini Vision
app.post(
  '/api/anpr/ai-read',
  aiRateLimiter,
  aiAccessControl,
  frameJsonParser,
  async (req, res) => {
    const { cropBase64, track_id, local_ocr_text, second_frame_text } = req.body || {};
    if (!cropBase64 || typeof cropBase64 !== 'string') {
      return res.status(400).json({ error: 'cropBase64 is required', isValidFormat: false });
    }

    const client = getGeminiClient();
    if (!client || !geminiReachable) {
      return res.status(503).json({
        error: 'AI plate read requires an active online Gemini connection.',
        reason: geminiLastErrorCode || 'NO_API_KEY',
        isValidFormat: false,
      });
    }

    try {
      const cleanBase64 = cropBase64.replace(/^data:image\/\w+;base64,/, '');
      const contents = [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'image/jpeg',
                data: cleanBase64,
              },
            },
            {
              text: `You are an automated optical reader for Indian vehicle license plates. Extract the registration plate alphanumeric characters from this vehicle/plate crop.
If the plate cannot be read with confidence, output "unreadable" for plate_text and set legible to false.
If uncertain about specific characters, mark them with "?" in plate_text (e.g. "KA01?4498") and list them in uncertain_characters.
Return structured JSON:
{
  "plate_text": string,
  "legible": boolean,
  "uncertain_characters": string[],
  "notes": string
}`,
            },
          ],
        },
      ];

      const response = await client.models.generateContent({
        model: activeGeminiModel,
        contents,
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      });

      const replyRaw = (response?.text || '').trim();
      let parsedJson: {
        plate_text?: string;
        legible?: boolean;
        uncertain_characters?: string[];
        notes?: string;
      } = {};

      try {
        parsedJson = JSON.parse(replyRaw);
      } catch {
        const jsonMatch = replyRaw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          try {
            parsedJson = JSON.parse(jsonMatch[0]);
          } catch {
            parsedJson = { plate_text: replyRaw, legible: true };
          }
        }
      }

      const extractedRaw = (parsedJson.plate_text || '').trim().toUpperCase();
      const isLegible = Boolean(parsedJson.legible !== false && !extractedRaw.includes('UNREADABLE') && !extractedRaw.includes('?'));
      const uncertainChars = Array.isArray(parsedJson.uncertain_characters) ? parsedJson.uncertain_characters : [];

      if (!isLegible || extractedRaw.length < 6) {
        return res.json({
          plateText: 'UNREADABLE',
          legible: false,
          uncertainCharacters: uncertainChars,
          isValidFormat: false,
          formatType: 'invalid',
          confidence: 0,
          isConfirmed: false,
          status: 'Needs review',
          dossier: null,
          dossierStatus: 'Plate read - no registry record',
          source: 'gemini-vision',
          model: activeGeminiModel,
        });
      }

      // Position-aware syntax correction for Indian formats
      const corrected = positionAwareCorrection(extractedRaw);
      const validation = validateStrictIndianPlate(corrected);

      // Dual-confirmation acceptance rule:
      // Valid (AI-assisted) ONLY if:
      // 1. Strict format valid
      // 2. AND confirmed by either: a second frame yielding same text, OR edit distance <= 1 with local OCR
      let isConfirmed = false;
      const cleanLocal = (local_ocr_text || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      const cleanSecond = (second_frame_text || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

      if (validation.isValid) {
        const matchesSecondFrame = cleanSecond && cleanSecond === corrected;
        const matchesLocalOcr = cleanLocal && levenshteinDistance(cleanLocal, corrected) <= 1;
        if (matchesSecondFrame || matchesLocalOcr) {
          isConfirmed = true;
        }
      }

      const finalStatus = isConfirmed ? 'Valid (AI-assisted)' : 'Needs review';
      const finalIsValid = isConfirmed && validation.isValid;

      // Simulated registry lookup: ONLY return records from mock database
      const mockDossier = finalIsValid ? MOCK_REGISTRY_DATABASE[corrected] : null;
      const dossierStatus = mockDossier ? 'Record verified' : 'Plate read - no registry record';

      return res.json({
        plateText: corrected,
        legible: true,
        uncertainCharacters: uncertainChars,
        isValidFormat: finalIsValid,
        formatType: validation.formatType,
        confidence: isConfirmed ? 92 : 65,
        isConfirmed,
        status: finalStatus,
        dossier: mockDossier || null,
        dossierStatus,
        source: 'gemini-vision',
        model: activeGeminiModel,
      });
    } catch (err: any) {
      console.error('[IBVAP /api/anpr/ai-read] Error calling Gemini:', err);
      const is429 = err?.status === 429 || String(err).includes('429') || String(err).toLowerCase().includes('rate');
      return res.status(is429 ? 429 : 500).json({
        error: is429 ? 'Rate limit reached from Gemini API' : 'Failed to read plate with AI model.',
        details: err?.message || String(err),
        retryAfter: is429 ? 2000 : undefined,
        isValidFormat: false,
      });
    }
  }
);

// POST /api/weapons/verify-crop - Multimodal verification of candidate weapon crop
app.post(
  '/api/weapons/verify-crop',
  aiRateLimiter,
  aiAccessControl,
  frameJsonParser,
  async (req, res) => {
    const { cropBase64, subclass } = req.body || {};
    if (!cropBase64 || typeof cropBase64 !== 'string') {
      return res.status(400).json({ error: 'cropBase64 is required', isWeapon: false });
    }

    const client = getGeminiClient();
    if (!client || !geminiReachable) {
      return res.status(503).json({
        error: 'AI weapon verification requires an active online Gemini connection.',
        reason: geminiLastErrorCode || 'NO_API_KEY',
        isWeapon: false,
      });
    }

    try {
      const cleanBase64 = cropBase64.replace(/^data:image\/\w+;base64,/, '');
      const contents = [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'image/jpeg',
                data: cleanBase64,
              },
            },
            {
              text: `You are an automated tactical forensics verification assistant.
An automated CCTV detector flagged this object crop as a candidate "${subclass || 'weapon'}".
Examine the image carefully. Determine whether this object is:
- A real weapon: "firearm", "bladed_weapon", or "blunt_object"
- Or NOT a weapon: benign everyday handheld object (smartphone, tablet, umbrella, tool, wrench, drill, beverage bottle, coffee mug, wallet, keys, stick, toy).

Respond in strict JSON format:
{
  "isWeapon": boolean,
  "classification": "firearm" | "bladed_weapon" | "blunt_object" | "not_a_weapon",
  "confidence": number,
  "reason": "1 concise sentence explaining the visual visual features",
  "recommendedAction": "confirm" | "dismiss_false_positive"
}`,
            },
          ],
        },
      ];

      const response = await client.models.generateContent({
        model: activeGeminiModel,
        contents,
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      });

      const responseText = response?.text?.trim() || '{}';
      let parsedJson: any = {};
      try {
        parsedJson = JSON.parse(responseText);
      } catch {
        parsedJson = { isWeapon: false, classification: 'not_a_weapon', confidence: 0.5, reason: responseText };
      }

      return res.json({
        status: 'ok',
        source: 'gemini-vision',
        model: activeGeminiModel,
        isWeapon: Boolean(parsedJson.isWeapon),
        classification: parsedJson.classification || 'not_a_weapon',
        confidence: typeof parsedJson.confidence === 'number' ? parsedJson.confidence : 0.7,
        reason: parsedJson.reason || 'Visual analysis completed.',
        verificationLabel: parsedJson.isWeapon ? 'AI-verified, needs operator confirmation' : 'AI-verified: Benign handheld item',
        timestamp: Date.now(),
      });
    } catch (err: any) {
      console.error('[IBVAP /api/weapons/verify-crop] Error calling Gemini:', err);
      return res.status(500).json({
        error: 'Failed to verify weapon crop with AI model.',
        details: err?.message || String(err),
        isWeapon: false,
      });
    }
  }
);

export function attachGatewayWebSocketProxy(server: http.Server): void {
  server.on('upgrade', (req, clientSocket, head) => {
    const rawUrl = req.url || '/';
    let targetPath: string | null = null;
    if (rawUrl.startsWith('/api/vision/ws/')) {
      targetPath = rawUrl.replace(/^\/api\/vision/, '');
    } else if (rawUrl.startsWith('/ws/')) {
      targetPath = rawUrl;
    }
    if (!targetPath) {
      return;
    }

    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(targetPath, getAiServiceUrl());
    } catch {
      clientSocket.destroy();
      return;
    }

    const upstreamPort = parseInt(upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? '443' : '80'), 10);
    const upstreamSocket = net.connect(upstreamPort, upstreamUrl.hostname, () => {
      const headerLines: string[] = [
        `GET ${upstreamUrl.pathname}${upstreamUrl.search} HTTP/1.1`,
        `Host: ${upstreamUrl.host}`,
      ];
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || v === undefined) continue;
        const val = Array.isArray(v) ? v.join(', ') : String(v);
        headerLines.push(`${k}: ${val}`);
      }
      if (process.env.SERVICE_TOKEN) {
        headerLines.push(`X-Service-Token: ${process.env.SERVICE_TOKEN}`);
      }
      headerLines.push('\r\n');
      upstreamSocket.write(headerLines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    const cleanup = () => {
      try { upstreamSocket.destroy(); } catch {}
      try { clientSocket.destroy(); } catch {}
    };
    upstreamSocket.on('error', cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('close', () => { try { upstreamSocket.destroy(); } catch {} });
    upstreamSocket.on('close', () => { try { clientSocket.destroy(); } catch {} });
  });
}

// Generic global error handler (never leaks raw error details)
const globalErrorHandler: express.ErrorRequestHandler = (err, _req, res, _next) => {
  console.error('[IBVAP Unhandled Server Error]', redactSecrets(err));
  res.status(500).json({
    error: 'An internal server error occurred while processing the surveillance request.',
    source: 'fallback',
    reason: 'internal server error',
  });
};
app.use(globalErrorHandler);

// -------------------------------------------------------------
// VITE DEV MIDDLEWARE & PRODUCTION STATIC SERVING
// -------------------------------------------------------------

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    const serviceToken = process.env.SERVICE_TOKEN?.trim();
    const defaultTokens = ['ibvap-internal-secret-token-change-in-prod', 'default-token', 'secret', ''];
    if (process.env.STRICT_PROD === 'true' && (!serviceToken || defaultTokens.includes(serviceToken))) {
      console.error('[SECURITY ERROR] Production mode cannot start with default or empty SERVICE_TOKEN. Configure SERVICE_TOKEN in environment.');
      process.exit(1);
    }
    if (!serviceToken || defaultTokens.includes(serviceToken)) {
      const crypto = await import('node:crypto');
      process.env.SERVICE_TOKEN = 'ibvap-prod-' + crypto.randomBytes(16).toString('hex');
      console.log('[IBVAP Gateway] Production mode: active with secure auto-generated SERVICE_TOKEN.');
    }
  }

  // Reject unknown API endpoints before SPA catch-all serves index.html
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  const candidateFrontendDirs = [
    path.resolve(process.cwd(), 'frontend'),
    path.resolve(process.cwd(), '../frontend'),
    path.resolve(__dirname, '../../frontend'),
    path.resolve(__dirname, '../frontend'),
  ];
  const frontendRoot = candidateFrontendDirs.find((d) => fs.existsSync(path.join(d, 'dist', 'index.html')) || fs.existsSync(d)) || candidateFrontendDirs[0];

  const distPath = path.resolve(frontendRoot, 'dist');
  const distIndex = path.join(distPath, 'index.html');

  // If in production mode or if frontend/dist exists, serve production build directly
  if (process.env.NODE_ENV === 'production' || (fs.existsSync(distIndex) && process.env.NODE_ENV !== 'development')) {
    console.log(`[IBVAP Gateway] Serving production build from: ${distPath}`);
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(distIndex);
    });
  } else {
    console.log(`[IBVAP Gateway] Development mode: Starting Vite middleware`);
    const vite = await createViteServer({
      root: frontendRoot,
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }
  app.use(globalErrorHandler);

  await verifyAndSelectLLM();

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`IBVAP Gateway running on port ${PORT} [Provider: ${activeProvider}, Model: ${activeLLMModel}]`);
  });
  attachGatewayWebSocketProxy(server);
}

if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
  startServer();
}

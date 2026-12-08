import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Send,
  Mic,
  MicOff,
  Paperclip,
  Sparkles,
  Bot,
  User,
  Shield,
  ShieldAlert,
  Clock,
  Radio,
  TrendingUp,
  FileCheck,
  CheckCircle2,
  XCircle,
  Edit3,
  RefreshCw,
  Search,
  SlidersHorizontal,
  ChevronRight,
  Maximize2,
  Minimize2,
  Wifi,
  WifiOff,
  AlertTriangle,
  History,
  CornerDownRight,
  X,
  FileText,
  RotateCcw,
  Key,
  Eye,
  EyeOff,
  Trash2,
} from 'lucide-react';
import Markdown from 'react-markdown';
import {
  AIChatMessage,
  AIDecisionAuditEntry,
  AIRecommendation,
  AISessionMemory,
  AlertIncident,
  CameraFeedItem,
  PlateRegistryRecord,
} from '../types';
import {
  processAICommand,
  evaluateRealtimeAnomalies,
  generateExplainableRecommendation,
  generateInvestigationReport,
} from '../services/aiCommandCenter';
import { getActiveCameraFrameSnapshot } from '../services/cameraFrameRegistry';
import { entityStore } from '../services/entityStore';
import { videoAnalysisService } from '../services/videoAnalysisService';
import {
  classifyCopilotQuery,
  isWelcomeChatMessage,
  buildClipChatScopeKey,
  extractFrameForTimestampNonDisruptive,
  sampleWholeClipFramesNonDisruptive,
} from '../services/copilotGrounding';
import {
  loadStoredChatHistory,
  saveStoredChatHistory,
  clearStoredChatHistory,
  loadStoredPlateRecords,
} from '../services/storageService';
import { ExplainableRecommendationCard } from './ExplainableRecommendationCard';
import { InvestigationReportCard } from './InvestigationReportCard';
import { AIPredictiveCard, AnomalyCard } from './AIPredictiveCard';

interface AICommandCenterProps {
  cameras: CameraFeedItem[];
  readyCameraCount?: number;
  alerts: AlertIncident[];
  plateRecords?: PlateRegistryRecord[];
  onAcknowledgeAlert: (alertId: string) => void;
  onEscalateAlert: (alertId: string) => void;
  onCloseAlert: (alertId: string) => void;
  onSelectPlate?: (plate: string) => void;
  onOpenIncidentModal?: (incident: AlertIncident) => void;
  isDocked?: boolean;
  onToggleDock?: () => void;
  initialQuery?: string | null;
  onClearInitialQuery?: () => void;
  initialAttachment?: any | null;
  onClearInitialAttachment?: () => void;
}

export const AICommandCenter: React.FC<AICommandCenterProps> = ({
  cameras,
  readyCameraCount,
  alerts,
  plateRecords,
  onAcknowledgeAlert,
  onEscalateAlert,
  onCloseAlert,
  onSelectPlate,
  onOpenIncidentModal,
  isDocked = false,
  onToggleDock,
  initialQuery,
  onClearInitialQuery,
  initialAttachment,
  onClearInitialAttachment,
}) => {
  // Active Subtab inside Command Center: 'chat' | 'anomalies_predictions' | 'audit_log'
  const [activeSubTab, setActiveSubTab] = useState<'chat' | 'anomalies_predictions' | 'audit_log'>('chat');

  // Copilot connection / model status state
  type CopilotState =
    | 'online'
    | 'configuring'
    | 'gateway_down'
    | 'starting_up'
    | 'no_api_key'
    | 'invalid_key'
    | 'quota_exceeded'
    | 'network_error'
    | 'model_unavailable'
    | 'inference_failed'
    | 'timeout';

  const [copilotStatus, setCopilotStatus] = useState<{
    online: boolean;
    state: CopilotState;
    providerStatus?: string;
    provider?: string;
    model?: string;
    hasKey?: boolean;
    hasGeminiKey?: boolean;
    lastInferenceLatencyMs?: number | null;
    reason: string;
    services?: Record<string, any>;
  }>({
    online: false,
    state: 'starting_up',
    providerStatus: 'NOT_CONFIGURED',
    reason: 'Checking copilot connection...',
  });

  const [isCheckingHealth, setIsCheckingHealth] = useState(false);
  const consecutiveFailuresRef = useRef(0);
  const keyModalLoadingRef = useRef(false);

  const mapServerProviderState = (data: any): CopilotState => {
    const ps = String(data?.providerStatus || '').toUpperCase();
    if (data?.verified || data?.reachable || data?.geminiReachable || ps === 'CONNECTED') return 'online';
    if (ps === 'CONFIGURING') return 'configuring';
    if (ps === 'TIMEOUT') return 'timeout';
    if (ps === 'INVALID_KEY') return 'invalid_key';
    if (ps === 'QUOTA_EXCEEDED') return 'quota_exceeded';
    if (ps === 'NETWORK_ERROR') return 'network_error';
    if (ps === 'MODEL_UNAVAILABLE') return 'model_unavailable';
    if (ps === 'INFERENCE_FAILED') return 'inference_failed';
    if (data?.status === 'starting' || data?.services?.gateway?.status === 'starting') return 'starting_up';
    if (!data?.hasKey && !data?.hasGeminiKey) return 'no_api_key';
    const err = String(data?.lastErrorCode || '').toUpperCase();
    if (err.includes('TIMEOUT') || err.includes('ETIMEDOUT')) {
      return 'timeout';
    }
    if (err.includes('INVALID_KEY') || err.includes('401') || err.includes('403') || err.includes('INVALID_ARGUMENT')) {
      return 'invalid_key';
    }
    if (err.includes('QUOTA') || err.includes('429') || err.includes('RESOURCE_EXHAUSTED')) {
      return 'quota_exceeded';
    }
    if (err.includes('NETWORK') || err.includes('ENOTFOUND') || err.includes('ECONN')) {
      return 'network_error';
    }
    if (err.includes('MODEL') || err.includes('404') || err.includes('NOT_FOUND')) {
      return 'model_unavailable';
    }
    return 'inference_failed';
  };

  const fetchCopilotStatus = useCallback(async () => {
    setIsCheckingHealth(true);
    try {
      const res = await fetch('/api/health', { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        consecutiveFailuresRef.current = 0;
        const data = await res.json();
        if (keyModalLoadingRef.current) {
          return;
        }
        const mapped = mapServerProviderState(data);
        if (mapped === 'online') {
          setCopilotStatus({
            online: true,
            state: 'online',
            providerStatus: data.providerStatus || 'CONNECTED',
            provider: data.provider || 'gemini',
            model: data.model,
            hasKey: Boolean(data.hasKey),
            hasGeminiKey: Boolean(data.hasGeminiKey),
            lastInferenceLatencyMs: data.lastInferenceLatencyMs ?? null,
            reason: `Connected to ${data.provider || 'Gemini'} (${data.model || 'model'})`,
            services: data.services,
          });
        } else if (mapped === 'starting_up') {
          setCopilotStatus({
            online: false,
            state: 'starting_up',
            providerStatus: data.providerStatus || 'CONFIGURING',
            hasKey: Boolean(data.hasKey),
            hasGeminiKey: Boolean(data.hasGeminiKey),
            reason: 'Services are starting up. Please wait...',
            services: data.services,
          });
        } else if (mapped === 'no_api_key') {
          setCopilotStatus({
            online: false,
            state: 'no_api_key',
            providerStatus: 'NOT_CONFIGURED',
            hasKey: false,
            hasGeminiKey: false,
            reason: 'No API key configured. Click to set your Gemini API key.',
            provider: data.provider,
            services: data.services,
          });
        } else {
          const fallbackReasons: Record<string, string> = {
            configuring: 'Verifying Gemini API credentials and available models...',
            timeout: 'Gemini verification timed out. Please check network access or retry.',
            invalid_key: 'Invalid API key. The configured key was rejected by Gemini.',
            quota_exceeded: 'Gemini quota or rate limit exceeded.',
            network_error: 'Network error reaching Gemini API.',
            model_unavailable: 'No compatible Gemini generateContent model available for this key.',
            inference_failed: 'Gemini inference check failed.',
          };
          setCopilotStatus({
            online: false,
            state: mapped,
            providerStatus: data.providerStatus || mapped.toUpperCase(),
            hasKey: Boolean(data.hasKey),
            hasGeminiKey: Boolean(data.hasGeminiKey),
            model: data.model,
            reason: data.lastErrorMessage || data.lastErrorCode || fallbackReasons[mapped] || 'Gemini provider error.',
            provider: data.provider,
            services: data.services,
          });
        }
      } else {
        consecutiveFailuresRef.current += 1;
        if (consecutiveFailuresRef.current >= 2) {
          setCopilotStatus({
            online: false,
            state: 'gateway_down',
            providerStatus: 'NETWORK_ERROR',
            reason: `Gateway returned HTTP ${res.status}.`,
          });
        }
      }
    } catch {
      consecutiveFailuresRef.current += 1;
      if (consecutiveFailuresRef.current >= 2) {
        setCopilotStatus({
          online: false,
          state: 'gateway_down',
          providerStatus: 'NETWORK_ERROR',
          reason: 'Gateway unreachable (port 3000 offline). Run npm run dev:all.',
        });
      }
    } finally {
      setIsCheckingHealth(false);
    }
  }, []);

  useEffect(() => {
    fetchCopilotStatus();
    const interval = setInterval(fetchCopilotStatus, 10000);
    return () => clearInterval(interval);
  }, [fetchCopilotStatus]);

  // In-app LLM API Key Modal state
  const [isKeyModalOpen, setIsKeyModalOpen] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<'gemini' | 'openai_compatible' | 'anthropic'>('gemini');
  const [providerBaseUrl, setProviderBaseUrl] = useState('');
  const [providerModel, setProviderModel] = useState('');
  const [keyInputValue, setKeyInputValue] = useState('');
  const [showKeySecret, setShowKeySecret] = useState(false);
  const [keyModalLoading, setKeyModalLoading] = useState(false);
  const [keyModalError, setKeyModalError] = useState<string | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<
    Array<{ id: string; name: string; displayName?: string; vision?: boolean; recommended?: boolean }>
  >([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const verifyAbortControllerRef = useRef<AbortController | null>(null);
  const verifyTimedOutRef = useRef(false);

  useEffect(() => {
    return () => {
      verifyAbortControllerRef.current?.abort();
    };
  }, []);

  const fetchAvailableModels = async (refresh = false, providerOverride?: 'gemini' | 'openai_compatible' | 'anthropic') => {
    const prov = providerOverride || selectedProvider;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const res = await fetch(`/api/ai/models?provider=${encodeURIComponent(prov)}${refresh ? '&refresh=1' : ''}`, {
        signal: AbortSignal.timeout(12000),
      });
      const data = await res.json();
      const models = Array.isArray(data?.availableModels) ? data.availableModels : [];
      setDiscoveredModels(models);
      if (data?.activeModel) {
        setProviderModel(data.activeModel);
      } else if (models.length > 0) {
        setProviderModel(models[0].id);
      }
      if (data?.error) {
        setModelsError(data.error);
      }
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        setModelsError('Model list request timed out after 12s.');
      } else {
        setModelsError('Unable to query Gateway model catalog.');
      }
    } finally {
      setModelsLoading(false);
    }
  };

  const handleOpenKeyModal = () => {
    setKeyModalError(null);
    setKeyInputValue('');
    setShowKeySecret(false);
    setIsKeyModalOpen(true);
    void fetchAvailableModels(false, selectedProvider);
  };

  const handleCancelKeyModal = () => {
    if (verifyAbortControllerRef.current) {
      verifyTimedOutRef.current = false;
      verifyAbortControllerRef.current.abort();
      verifyAbortControllerRef.current = null;
    }
    keyModalLoadingRef.current = false;
    setKeyModalLoading(false);
    setIsKeyModalOpen(false);
    void fetchCopilotStatus();
  };

  const handleSelectModel = async (newModelId: string) => {
    setProviderModel(newModelId);
    if (!copilotStatus.hasKey && !copilotStatus.hasGeminiKey && !copilotStatus.online) {
      return;
    }
    verifyAbortControllerRef.current?.abort();
    const ac = new AbortController();
    verifyAbortControllerRef.current = ac;
    verifyTimedOutRef.current = false;
    const timeoutId = window.setTimeout(() => {
      verifyTimedOutRef.current = true;
      ac.abort();
    }, 26000);

    keyModalLoadingRef.current = true;
    setKeyModalLoading(true);
    setKeyModalError(null);
    try {
      const res = await fetch('/api/ai/select-model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: newModelId }),
        signal: ac.signal,
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setCopilotStatus((prev) => ({
          ...prev,
          online: true,
          state: 'online',
          providerStatus: 'CONNECTED',
          model: data.model || newModelId,
          lastInferenceLatencyMs: data.latencyMs ?? prev.lastInferenceLatencyMs,
          reason: `Connected to ${data.provider || selectedProvider} (${data.model || newModelId})`,
        }));
      } else {
        setKeyModalError(data.message || 'Selected model could not be verified.');
      }
    } catch (err: any) {
      if (verifyTimedOutRef.current) {
        setKeyModalError('Model verification timed out after 25s. Click Retry or choose another model.');
      } else if (err?.name !== 'AbortError') {
        setKeyModalError('Network error verifying selected model.');
      }
    } finally {
      window.clearTimeout(timeoutId);
      if (verifyAbortControllerRef.current === ac) {
        verifyAbortControllerRef.current = null;
      }
      keyModalLoadingRef.current = false;
      setKeyModalLoading(false);
    }
  };

  const handleSaveKey = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const clean = keyInputValue.trim();
    if (!clean) {
      setKeyModalError(`Please enter a valid ${selectedProvider === 'gemini' ? 'Gemini' : selectedProvider} API key.`);
      return;
    }

    verifyAbortControllerRef.current?.abort();
    const ac = new AbortController();
    verifyAbortControllerRef.current = ac;
    verifyTimedOutRef.current = false;
    const prevStatusSnapshot = copilotStatus;

    const clientTimeoutId = window.setTimeout(() => {
      verifyTimedOutRef.current = true;
      ac.abort();
    }, 26000);

    keyModalLoadingRef.current = true;
    setKeyModalLoading(true);
    setKeyModalError(null);
    setCopilotStatus((prev) => ({
      ...prev,
      online: prev.online,
      state: 'configuring',
      providerStatus: 'CONFIGURING',
      reason: 'Verifying credentials and available models (up to 25s)...',
    }));

    try {
      const res = await fetch('/api/ai/set-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: clean,
          provider: selectedProvider,
          baseUrl: providerBaseUrl.trim() || undefined,
          model: providerModel.trim() || undefined,
        }),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (Array.isArray(data.availableModels)) {
          setDiscoveredModels(
            data.availableModels.map((m: any) => ({
              id: m.id,
              name: m.recommended ? `${m.displayName || m.id} (Recommended)` : m.displayName || m.id,
              displayName: m.displayName,
              vision: m.supportsImageInput,
              recommended: m.recommended,
            }))
          );
        }
        setProviderModel(data.model || '');
        setCopilotStatus({
          online: true,
          state: 'online',
          providerStatus: data.providerStatus || 'CONNECTED',
          provider: data.provider || selectedProvider,
          model: data.model,
          hasKey: true,
          hasGeminiKey: (data.provider || selectedProvider) === 'gemini',
          lastInferenceLatencyMs: data.latencyMs ?? null,
          reason: `Connected to ${data.provider || selectedProvider} (${data.model || 'verified'})`,
        });
        setIsKeyModalOpen(false);
        setKeyInputValue('');
      } else {
        if (prevStatusSnapshot.online) {
          setCopilotStatus(prevStatusSnapshot);
        } else {
          const failedState = mapServerProviderState(data);
          setCopilotStatus((prev) => ({
            ...prev,
            online: false,
            state: failedState === 'online' ? 'inference_failed' : failedState,
            providerStatus: data.providerStatus || data.error || 'INVALID_KEY',
            hasKey: Boolean(data.providerStatus && data.providerStatus !== 'NOT_CONFIGURED'),
            hasGeminiKey: Boolean(data.providerStatus && data.providerStatus !== 'NOT_CONFIGURED' && selectedProvider === 'gemini'),
            reason: data.message || 'Key verification failed.',
          }));
        }
        setKeyModalError(data.message || `Key verification failed (HTTP ${res.status}). Check your key and click Retry.`);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' && !verifyTimedOutRef.current) {
        setCopilotStatus(prevStatusSnapshot);
        setKeyModalError('Verification cancelled. You can edit the key and click Save & Connect to retry.');
      } else if (verifyTimedOutRef.current || err?.name === 'TimeoutError') {
        if (prevStatusSnapshot.online) {
          setCopilotStatus(prevStatusSnapshot);
        } else {
          setCopilotStatus((prev) => ({
            ...prev,
            online: false,
            state: 'timeout',
            providerStatus: 'TIMEOUT',
            reason: 'Verification timed out after 25s.',
          }));
        }
        setKeyModalError(
          'Gemini key verification timed out after 25 seconds. Check your internet access to Google AI Studio and click Retry.'
        );
      } else {
        if (prevStatusSnapshot.online) {
          setCopilotStatus(prevStatusSnapshot);
        } else {
          setCopilotStatus((prev) => ({
            ...prev,
            online: false,
            state: 'network_error',
            providerStatus: 'NETWORK_ERROR',
            reason: 'Network error connecting to gateway.',
          }));
        }
        setKeyModalError('Network error connecting to Gateway. Ensure Gateway is running and click Retry.');
      }
    } finally {
      window.clearTimeout(clientTimeoutId);
      if (verifyAbortControllerRef.current === ac) {
        verifyAbortControllerRef.current = null;
      }
      keyModalLoadingRef.current = false;
      setKeyModalLoading(false);
    }
  };

  const handleRemoveKey = async () => {
    setKeyModalLoading(true);
    setKeyModalError(null);
    try {
      const res = await fetch('/api/ai/remove-key', { method: 'POST' });
      if (res.ok) {
        setDiscoveredModels([]);
        setProviderModel('');
        setCopilotStatus({
          online: false,
          state: 'no_api_key',
          providerStatus: 'NOT_CONFIGURED',
          hasKey: false,
          hasGeminiKey: false,
          reason: 'NO_API_KEY',
        });
        setIsKeyModalOpen(false);
        setKeyInputValue('');
      }
    } catch {
      setKeyModalError('Failed to remove key from gateway.');
    } finally {
      setKeyModalLoading(false);
    }
  };

  const pickDefaultCamera = useCallback((cams: CameraFeedItem[]) => {
    if (!cams || cams.length === 0) return undefined;
    const completedState = entityStore
      .getAllStates()
      .find((s) => s.analysisStatus === 'COMPLETED' && cams.some((c) => c.id === s.cameraId));
    if (completedState) {
      const matched = cams.find((c) => c.id === completedState.cameraId);
      if (matched) return matched;
    }
    return (
      cams.find((c) => !c.archived && !c.isTestFixture && c.sourceUrl && !c.sourceUrl.startsWith('blob:')) ||
      cams[cams.length - 1] ||
      cams[0]
    );
  }, []);

  const [selectedCameraId, setSelectedCameraId] = useState<string | undefined>(() => pickDefaultCamera(cameras)?.id);

  useEffect(() => {
    if (!cameras || cameras.length === 0) {
      if (selectedCameraId !== undefined) setSelectedCameraId(undefined);
      return;
    }
    if (!selectedCameraId || !cameras.some((c) => c.id === selectedCameraId)) {
      setSelectedCameraId(pickDefaultCamera(cameras)?.id);
    }
  }, [cameras, selectedCameraId, pickDefaultCamera]);

  const activeCamera = cameras.find((c) => c.id === selectedCameraId) || pickDefaultCamera(cameras);
  const activeCamAnalysisMeta = activeCamera ? videoAnalysisService.getAnalysisMeta(activeCamera.id) : undefined;
  const activeCamSharedState = activeCamera ? entityStore.getCameraState(activeCamera.id) : undefined;
  const activeChatScope = buildClipChatScopeKey(
    activeCamera,
    activeCamAnalysisMeta?.analysisId || activeCamSharedState?.analysisId
  );

  const readyCount = readyCameraCount ?? cameras.length;
  const buildFreshWelcome = useCallback(
    (): AIChatMessage[] => [
      {
        id: `welcome-${Date.now()}`,
        sender: 'ai',
        isWelcome: true,
        text: `**IBVAP AI Command Center is active & grounded in live surveillance state.**

I continuously analyze your workspace feeds (${readyCount} ready${cameras.length !== readyCount ? ` / ${cameras.length} registered` : ''}), real-time alerts (${alerts.length} logged), virtual perimeter breaches, and ANPR license plate scans.

Ask me anything or pick a quick command to begin:`,
        timestamp: Date.now(),
      },
    ],
    [readyCount, cameras.length, alerts.length]
  );

  // Chat message state initialized from persistent storage scoped to current footage
  const [messages, setMessages] = useState<AIChatMessage[]>(() => {
    const stored = loadStoredChatHistory(activeChatScope);
    if (stored && stored.length > 0) return stored;
    return buildFreshWelcome();
  });

  // Track active scope changes: switch conversation and reset session memory when clip changes
  const prevChatScopeRef = useRef(activeChatScope);
  useEffect(() => {
    if (prevChatScopeRef.current !== activeChatScope) {
      prevChatScopeRef.current = activeChatScope;
      const stored = loadStoredChatHistory(activeChatScope);
      setMessages(stored && stored.length > 0 ? stored : buildFreshWelcome());
      setAttachedFile(null);
      setSessionMemory({
        investigationCount: 0,
        focusedCameraId: activeCamera?.id,
      });
    }
  }, [activeChatScope, buildFreshWelcome, activeCamera?.id]);

  // When all cameras are cleared (platform reset), reset chat immediately
  useEffect(() => {
    if (cameras.length === 0) {
      clearStoredChatHistory();
      setMessages(buildFreshWelcome());
    }
  }, [cameras.length, buildFreshWelcome]);

  // Persist chat messages on update scoped to active footage
  useEffect(() => {
    saveStoredChatHistory(messages, activeChatScope);
  }, [messages, activeChatScope]);

  const handleClearChat = useCallback(() => {
    clearStoredChatHistory(activeChatScope);
    setMessages(buildFreshWelcome());
  }, [activeChatScope, buildFreshWelcome]);

  const [inputQuery, setInputQuery] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [attachedFile, setAttachedFile] = useState<{
    name: string;
    type: 'image' | 'video' | 'doc';
    url: string;
  } | null>(null);

  // Network / Connectivity Status
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Handle initialAttachment if passed from Live Monitor
  useEffect(() => {
    if (initialAttachment) {
      setAttachedFile(initialAttachment);
      if (onClearInitialAttachment) onClearInitialAttachment();
    }
  }, [initialAttachment, onClearInitialAttachment]);

  // AI Session Memory
  const [sessionMemory, setSessionMemory] = useState<AISessionMemory>({
    investigationCount: 0,
  });

  // Decisions Audit Log (Operator decisions on recommendations)
  const [decisionAuditLog, setDecisionAuditLog] = useState<AIDecisionAuditEntry[]>([]);

  // Speech Recognition ref
  const speechRecognitionRef = useRef<any>(null);

  // File input ref for multimodal
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Auto-scroll chat container
  const chatScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [messages, isProcessing]);

  // Voice Input (Web Speech API)
  const handleToggleVoice = () => {
    if (isListening) {
      if (speechRecognitionRef.current) {
        speechRecognitionRef.current.stop();
      }
      setIsListening(false);
      return;
    }

    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      alert('Speech Recognition is not supported on this browser. Try Chrome or Edge.');
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.lang = 'en-US';
      recognition.continuous = false;
      recognition.interimResults = false;

      recognition.onstart = () => {
        setIsListening(true);
      };

      recognition.onresult = (event: any) => {
        const transcript = event.results[0][0].transcript;
        if (transcript) {
          setInputQuery(transcript);
        }
        setIsListening(false);
      };

      recognition.onerror = () => {
        setIsListening(false);
      };

      recognition.onend = () => {
        setIsListening(false);
      };

      speechRecognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      console.warn('Voice recognition init failed:', err);
      setIsListening(false);
    }
  };

  // Multimodal file upload
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const fileType = file.type.startsWith('video')
      ? 'video'
      : file.type.startsWith('image')
      ? 'image'
      : 'doc';
    const previewUrl = URL.createObjectURL(file);

    setAttachedFile({
      name: file.name,
      type: fileType,
      url: previewUrl,
    });
  };

  // Dispatch Query Execution
  const handleExecuteQuery = async (queryText?: string, attachmentOverride?: any) => {
    const text = (queryText !== undefined ? queryText : inputQuery).trim();
    const currentAttachment = attachmentOverride || attachedFile;
    if (!text && !currentAttachment) return;

    const userMessage: AIChatMessage = {
      id: `user-msg-${Date.now()}`,
      sender: 'user',
      text: text || `[Uploaded visual asset: ${currentAttachment?.name || 'media crop'}]`,
      timestamp: Date.now(),
      attachment: currentAttachment || undefined,
    };

    setMessages((prev) => [...prev, userMessage]);
    setInputQuery('');
    setAttachedFile(null);
    setIsProcessing(true);

    const aiMsgId = `ai-msg-${Date.now()}`;
    const placeholderAiMessage: AIChatMessage = {
      id: aiMsgId,
      sender: 'ai',
      text: '',
      timestamp: Date.now(),
      source: 'gemini',
      retryQuery: text,
      isStreaming: true,
    };
    setMessages((prev) => [...prev, placeholderAiMessage]);

    try {
      // 1. Capture & freeze active camera/clip/playback state synchronously at submission time
      const fallbackCam = activeCamera || pickDefaultCamera(cameras) || cameras[0];
      const targetCamId = fallbackCam?.id;
      const targetCamObj = cameras.find((c) => c.id === targetCamId) || fallbackCam;
      const targetCamName = targetCamObj?.name || 'Primary Surveillance Feed';

      const frameSnapshot = getActiveCameraFrameSnapshot(targetCamId);
      const sharedState = targetCamId ? entityStore.getCameraState(targetCamId) : null;
      const cachedAnalysis = targetCamId ? videoAnalysisService.getCachedAnalysis(targetCamId) : undefined;
      const analysisMeta = targetCamId ? videoAnalysisService.getAnalysisMeta(targetCamId) : undefined;
      const activeAnalysisId =
        analysisMeta?.analysisId || cachedAnalysis?.analysisId || sharedState?.analysisId;
      const activeClipHash =
        targetCamObj?.clipHash || analysisMeta?.clipHash || cachedAnalysis?.clipHash || sharedState?.clipHash;
      const knownDurationSec = cachedAnalysis?.duration || 0;

      const frozenCurrentTime = frameSnapshot?.currentTime ?? sharedState?.videoTime ?? 0;
      const frozenVisibleNow = [...(frameSnapshot?.trackedObjects || sharedState?.visibleEntitiesNow || [])];
      const frozenFrameBase64 = frameSnapshot?.dataUrl;
      const isMovementQuery = /\b(move|moving|motion|speed|fast|slow|direction|velocity|towards|where did)\b/i.test(text);
      const frozenMotionBase64 = isMovementQuery ? frameSnapshot?.motionDataUrl : undefined;

      // Target crop if operator asked about a specific vehicle/person
      let attachedCrop: string | undefined = undefined;
      let attachedTrackId: number | string | undefined = undefined;
      if (currentAttachment) {
        if (currentAttachment.url) attachedCrop = currentAttachment.url;
        if (currentAttachment.trackId !== undefined) attachedTrackId = currentAttachment.trackId;
      }

      // 2. Classify query intent & resolve exact frame without disrupting live video playback
      const queryClass = classifyCopilotQuery(text);
      let frameBase64: string | undefined = undefined;
      let motionFrameBase64: string | undefined = undefined;
      let currentTime: number | undefined = frozenCurrentTime;
      let visibleNow = frozenVisibleNow;
      let sampledFrames: Array<{ timestampSec: number; frameBase64: string }> | undefined = undefined;

      if (queryClass.intent === 'timestamp' && queryClass.requestedTimestampSec !== null) {
        const reqTs = queryClass.requestedTimestampSec;
        if (frozenFrameBase64 && Math.abs(frozenCurrentTime - reqTs) <= 0.35) {
          frameBase64 = frozenFrameBase64;
          currentTime = Number(frozenCurrentTime.toFixed(2));
          visibleNow = targetCamId ? videoAnalysisService.getDetectionsAtTime(targetCamId, currentTime) : frozenVisibleNow;
        } else {
          const extracted = await extractFrameForTimestampNonDisruptive({
            sourceUrl: targetCamObj?.sourceUrl,
            clipHash: activeClipHash,
            targetSec: reqTs,
            knownDurationSec,
          });
          if (extracted.ok && extracted.frameBase64 && typeof extracted.actualTimeSec === 'number') {
            frameBase64 = extracted.frameBase64;
            currentTime = Number(extracted.actualTimeSec.toFixed(2));
            visibleNow = targetCamId
              ? videoAnalysisService.getDetectionsAtTime(targetCamId, currentTime)
              : [];
          } else {
            frameBase64 = undefined;
            currentTime = extracted.outOfRange ? undefined : reqTs;
            visibleNow = !extracted.outOfRange && targetCamId
              ? videoAnalysisService.getDetectionsAtTime(targetCamId, reqTs)
              : [];
          }
        }
      } else if (queryClass.intent === 'follow_up_correction') {
        // Never blindly attach an unrelated live still frame on a generic follow-up correction
        frameBase64 = undefined;
        motionFrameBase64 = undefined;
        currentTime = undefined;
        visibleNow = [];
      } else if (queryClass.intent === 'whole_clip') {
        const wantsVisualOverview = /\b(explain|describe|overview|summarize|scene|happening|going on)\b/i.test(text);
        if (wantsVisualOverview && knownDurationSec > 1.5 && (targetCamObj?.sourceUrl || activeClipHash)) {
          const sampled = await sampleWholeClipFramesNonDisruptive({
            sourceUrl: targetCamObj?.sourceUrl,
            clipHash: activeClipHash,
            durationSec: knownDurationSec,
          });
          if (sampled.length > 0) {
            sampledFrames = sampled;
          }
        }
        frameBase64 = undefined;
        motionFrameBase64 = undefined;
      } else {
        // current_frame or general_telemetry: use exact frozen snapshot captured at submission
        frameBase64 = frozenFrameBase64;
        motionFrameBase64 = frozenMotionBase64;
        currentTime = Number(frozenCurrentTime.toFixed(2));
      }

      // 3. Prepare clean conversation history excluding welcome banners & blank placeholders
      const historyPayload = messages
        .filter((m) => !isWelcomeChatMessage(m) && m.sender !== 'system' && Boolean(m.text && m.text.trim()))
        .slice(-10)
        .map((m) => ({
          sender: m.sender,
          text: m.text,
        }));

      // 4. Send validated camera/analysis identifiers + frozen/aligned telemetry snapshot
      const allZones = targetCamObj?.zones || cameras.flatMap((c) => c.zones || []);

      const scopedAlerts = targetCamId
        ? alerts.filter((a) => !a.cameraId || a.cameraId === targetCamId).slice(0, 20)
        : alerts.slice(0, 20);

      const contextPayload = {
        cameraId: targetCamId,
        analysisId: activeAnalysisId,
        clipHash: activeClipHash,
        cameras: cameras.map((c) => ({
          id: c.id,
          name: c.name,
          status: c.status,
          zones: c.zones,
          fileName: (c as any).fileName,
        })),
        alerts: scopedAlerts,
        entities: visibleNow,
        zones: allZones,
        videoTime: currentTime,
      };

      // Call streaming backend AI Copilot endpoint
      const res = await fetch('/api/ai/chat?stream=true', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          history: historyPayload,
          frameBase64,
          motionFrameBase64,
          attachedCrop,
          attachedTrackId,
          cameraId: targetCamId,
          cameraName: targetCamName,
          analysisId: activeAnalysisId,
          clipHash: activeClipHash,
          currentTime,
          requestedTimestampSec: queryClass.requestedTimestampSec,
          queryIntent: queryClass.intent,
          sampledFrames,
          context: contextPayload,
          stream: true,
        }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let accumulatedText = '';
        let streamDone = false;
        let finalSource: AIChatMessage['source'] = 'gemini';
        let finalProvider: string | undefined = undefined;
        let finalModel: string | undefined = undefined;
        let finalReason: string | undefined = undefined;
        let finalLatencyMs: number | undefined = undefined;
        let finalFrameTimestampSec: number | null | undefined = undefined;
        let finalRequestedTimestampSec: number | null | undefined = queryClass.requestedTimestampSec;
        let finalSampledTimestampsSec: number[] | undefined = undefined;
        let finalVisionUsed: boolean | undefined = undefined;
        let finalFailureCategory: string | undefined = undefined;
        let finalErrorMessage: string | undefined = undefined;
        let buffer = '';

        while (!streamDone) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr) continue;
            try {
              const parsed = JSON.parse(dataStr);
              if (parsed.text) {
                accumulatedText += parsed.text;
              }
              if (parsed.source) finalSource = parsed.source;
              if (parsed.provider) finalProvider = parsed.provider;
              if (parsed.model) finalModel = parsed.model;
              if (parsed.reason) finalReason = parsed.reason;
              if (typeof parsed.latencyMs === 'number') finalLatencyMs = parsed.latencyMs;
              if (parsed.frameTimestampSec !== undefined) finalFrameTimestampSec = parsed.frameTimestampSec;
              if (parsed.requestedTimestampSec !== undefined) finalRequestedTimestampSec = parsed.requestedTimestampSec;
              if (Array.isArray(parsed.sampledTimestampsSec)) finalSampledTimestampsSec = parsed.sampledTimestampsSec;
              if (typeof parsed.visionUsed === 'boolean') finalVisionUsed = parsed.visionUsed;
              if (parsed.failureCategory) finalFailureCategory = parsed.failureCategory;
              if (parsed.errorMessage) finalErrorMessage = parsed.errorMessage;
              if (parsed.providerStatus && parsed.source !== 'validation') {
                const nextState = mapServerProviderState({
                  providerStatus: parsed.providerStatus,
                  verified: parsed.providerStatus === 'CONNECTED',
                  hasKey: parsed.providerStatus !== 'NOT_CONFIGURED',
                });
                setCopilotStatus((prev) => ({
                  ...prev,
                  online: nextState === 'online',
                  state: nextState,
                  providerStatus: parsed.providerStatus,
                  model: finalModel || prev.model,
                  reason: parsed.errorMessage || prev.reason,
                }));
              }
              if (parsed.done) {
                streamDone = true;
              }

              setMessages((prev) =>
                prev.map((m) =>
                  m.id === aiMsgId
                    ? {
                        ...m,
                        text: accumulatedText,
                        source: finalSource,
                        provider: finalProvider,
                        model: finalModel,
                        reason: finalReason,
                        latencyMs: finalLatencyMs,
                        frameTimestampSec: finalFrameTimestampSec,
                        requestedTimestampSec: finalRequestedTimestampSec,
                        sampledTimestampsSec: finalSampledTimestampsSec,
                        visionUsed: finalVisionUsed,
                        failureCategory: finalFailureCategory,
                        errorMessage: finalErrorMessage,
                        isStreaming: !streamDone,
                      }
                    : m
                )
              );
            } catch {
              // Ignore partial or non-JSON SSE lines
            }
          }
        }

        const cleanAccumulated = accumulatedText.trim();
        const safeFallbackText =
          'No response received from AI service. Verify Gateway status or ensure video analysis has completed.';

        setMessages((prev) =>
          prev.map((m) =>
            m.id === aiMsgId
              ? {
                  ...m,
                  text: cleanAccumulated || safeFallbackText,
                  source: finalSource,
                  provider: finalProvider,
                  model: finalModel,
                  reason: finalReason,
                  latencyMs: finalLatencyMs,
                  frameTimestampSec: finalFrameTimestampSec,
                  requestedTimestampSec: finalRequestedTimestampSec,
                  sampledTimestampsSec: finalSampledTimestampsSec,
                  visionUsed: finalVisionUsed,
                  failureCategory: finalFailureCategory,
                  errorMessage: finalErrorMessage,
                  isStreaming: false,
                }
              : m
          )
        );
      } else {
        // Fallback for non-streaming or explicit error JSON payload
        const data = await res.json().catch(() => ({}));
        const rawText = (data.text || '').trim();
        const errorDetail =
          data.message || data.error || (!res.ok ? `Gateway returned HTTP ${res.status}` : '');
        const responseText =
          rawText ||
          (errorDetail
            ? `Analysis Context Error: ${errorDetail}`
            : 'Completed analysis data is not available for this video yet. Please finish video analysis before requesting a scene summary.');
        const source: AIChatMessage['source'] =
          data.source === 'gemini' || data.source === 'openai_compatible' || data.source === 'anthropic' || data.source === 'validation'
            ? data.source
            : 'fallback';
        setMessages((prev) =>
          prev.map((m) =>
            m.id === aiMsgId
              ? {
                  ...m,
                  text: responseText,
                  source,
                  provider: data.provider,
                  model: data.model,
                  reason: data.reason || data.error,
                  latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : undefined,
                  frameTimestampSec: data.frameTimestampSec !== undefined ? data.frameTimestampSec : undefined,
                  requestedTimestampSec: data.requestedTimestampSec !== undefined ? data.requestedTimestampSec : queryClass.requestedTimestampSec,
                  sampledTimestampsSec: Array.isArray(data.sampledTimestampsSec) ? data.sampledTimestampsSec : undefined,
                  visionUsed: data.visionUsed,
                  failureCategory: data.failureCategory || data.providerStatus,
                  errorMessage: data.errorMessage || errorDetail || undefined,
                  isStreaming: false,
                }
              : m
          )
        );
      }
    } catch (networkErr: any) {
      console.warn('AI endpoint communication notice:', networkErr);
      const isGatewayDown = networkErr?.message?.includes('Failed to fetch') || networkErr?.message?.includes('NetworkError') || !navigator.onLine;
      const errorMsg = isGatewayDown
        ? '⚠️ **Gateway Unreachable**: The gateway service (port 3000) is currently offline or disconnected.'
        : `⚠️ **Copilot Request Failed**: ${networkErr?.message || 'Unable to reach Gateway service.'}`;

      setMessages((prev) =>
        prev.map((m) =>
          m.id === aiMsgId
            ? {
                ...m,
                text: errorMsg,
                source: 'fallback',
                reason: isGatewayDown ? 'gateway_offline' : 'network_error',
                isStreaming: false,
              }
            : m
        )
      );
    } finally {
      setIsProcessing(false);
    }
  };

  // Automatically execute pending initial query forwarded from CommandBar / Live Monitor
  useEffect(() => {
    if (initialQuery && initialQuery.trim()) {
      handleExecuteQuery(initialQuery.trim(), initialAttachment);
      onClearInitialQuery?.();
      onClearInitialAttachment?.();
    }
  }, [initialQuery]);

  // Form submit
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    handleExecuteQuery(inputQuery);
  };

  // Helper to find recommendation across messages
  const updateRecommendationState = (
    recId: string,
    updates: Partial<AIRecommendation>
  ) => {
    setMessages((prev) =>
      prev.map((msg) => {
        let updated = false;
        let newRec = msg.recommendation;
        let newReport = msg.investigationReport;

        if (msg.recommendation && msg.recommendation.id === recId) {
          newRec = { ...msg.recommendation, ...updates };
          updated = true;
        }
        if (
          msg.investigationReport &&
          msg.investigationReport.recommendation &&
          msg.investigationReport.recommendation.id === recId
        ) {
          newReport = {
            ...msg.investigationReport,
            recommendation: {
              ...msg.investigationReport.recommendation,
              ...updates,
            },
          };
          updated = true;
        }

        if (updated) {
          return {
            ...msg,
            recommendation: newRec,
            investigationReport: newReport,
          };
        }
        return msg;
      })
    );
  };

  // Human-in-the-loop decision: Accept
  const handleAcceptRecommendation = (recId: string, note?: string) => {
    // Find target recommendation
    let targetRec: AIRecommendation | undefined;
    for (const msg of messages) {
      if (msg.recommendation?.id === recId) targetRec = msg.recommendation;
      if (msg.investigationReport?.recommendation?.id === recId)
        targetRec = msg.investigationReport.recommendation;
      if (targetRec) break;
    }

    const now = Date.now();
    updateRecommendationState(recId, {
      status: 'accepted',
      decidedAt: now,
      operatorNote: note || 'Operator approved AI recommendation without modification.',
    });

    // Execute real platform action if tied to incident
    if (targetRec?.incidentId) {
      if (targetRec.actionType === 'escalate' || targetRec.actionType === 'dispatch') {
        onEscalateAlert(targetRec.incidentId);
      } else if (targetRec.actionType === 'acknowledge') {
        onAcknowledgeAlert(targetRec.incidentId);
      }
    }

    // Log to Decision Audit Log
    const auditEntry: AIDecisionAuditEntry = {
      id: `dec-${now}`,
      recommendationId: recId,
      suggestionTitle: targetRec?.title || 'Operational Recommendation',
      recommendedAction: targetRec?.recommendedAction || 'Action approved',
      decision: 'accepted',
      operator: 'Security Operator (Watch Station 1)',
      note: note || 'Confirmed and committed to field operations.',
      appliedAction: targetRec?.recommendedAction || 'Action applied',
      timestamp: now,
      sourceCamera: targetRec?.cameraName,
      sourceIncidentId: targetRec?.incidentId,
    };
    setDecisionAuditLog((prev) => [auditEntry, ...prev]);
  };

  // Human-in-the-loop decision: Modify
  const handleModifyRecommendation = (
    recId: string,
    modifiedAction: string,
    note?: string
  ) => {
    let targetRec: AIRecommendation | undefined;
    for (const msg of messages) {
      if (msg.recommendation?.id === recId) targetRec = msg.recommendation;
      if (msg.investigationReport?.recommendation?.id === recId)
        targetRec = msg.investigationReport.recommendation;
      if (targetRec) break;
    }

    const now = Date.now();
    updateRecommendationState(recId, {
      status: 'modified',
      decidedAt: now,
      modifiedAction,
      operatorNote: note || 'Operator modified the tactical directive.',
    });

    if (targetRec?.incidentId) {
      onEscalateAlert(targetRec.incidentId);
    }

    const auditEntry: AIDecisionAuditEntry = {
      id: `dec-${now}`,
      recommendationId: recId,
      suggestionTitle: targetRec?.title || 'Operational Recommendation',
      recommendedAction: targetRec?.recommendedAction || '',
      decision: 'modified',
      operator: 'Security Operator (Watch Station 1)',
      note: note || 'Tactical directive customized by human controller.',
      appliedAction: modifiedAction,
      timestamp: now,
      sourceCamera: targetRec?.cameraName,
      sourceIncidentId: targetRec?.incidentId,
    };
    setDecisionAuditLog((prev) => [auditEntry, ...prev]);
  };

  // Human-in-the-loop decision: Reject
  const handleRejectRecommendation = (recId: string, reason: string) => {
    let targetRec: AIRecommendation | undefined;
    for (const msg of messages) {
      if (msg.recommendation?.id === recId) targetRec = msg.recommendation;
      if (msg.investigationReport?.recommendation?.id === recId)
        targetRec = msg.investigationReport.recommendation;
      if (targetRec) break;
    }

    const now = Date.now();
    updateRecommendationState(recId, {
      status: 'rejected',
      decidedAt: now,
      operatorNote: `Rejected by operator: ${reason}`,
    });

    const auditEntry: AIDecisionAuditEntry = {
      id: `dec-${now}`,
      recommendationId: recId,
      suggestionTitle: targetRec?.title || 'Operational Recommendation',
      recommendedAction: targetRec?.recommendedAction || '',
      decision: 'rejected',
      operator: 'Security Operator (Watch Station 1)',
      note: `Operator rejection reason: ${reason}`,
      appliedAction: 'None (Action dismissed)',
      timestamp: now,
      sourceCamera: targetRec?.cameraName,
      sourceIncidentId: targetRec?.incidentId,
    };
    setDecisionAuditLog((prev) => [auditEntry, ...prev]);
  };

  // Real-time anomalies & predictions snapshot
  const { anomalies, predictions } = evaluateRealtimeAnomalies(cameras, alerts);

  // Quick Prompt Chips
  const promptChips = [
    { label: "👁️ Explain what's going on in the footage", query: "Explain what's going on in the footage" },
    { label: "🚗 How many vehicles & pedestrians were detected?", query: "How many vehicles and pedestrians were detected?" },
    { label: "⚠️ Why did the alert fire?", query: "Why did the alert fire?" },
    { label: "📋 Show plates read & review", query: "Show license plates read and needing review" },
    { label: "🕒 What happened at 10 seconds?", query: "What happened at 10s?" },
    { label: "📍 Which zone had security activity?", query: "Which zone had security activity?" },
    { label: "Recommend action", query: "Recommend action" },
    { label: "Show today's critical events", query: "Show me today's critical events" },
    { label: "Predictive intelligence scan", query: "Run predictive intelligence scan" },
  ];

  return (
    <div
      id="ai-command-center-container"
      className={`flex flex-col rounded-xl border border-neutral-800 bg-neutral-950 text-neutral-100 shadow-2xl overflow-hidden ${
        isDocked ? 'h-[calc(100vh-100px)] w-full' : 'h-[calc(100vh-140px)] w-full'
      }`}
    >
      {/* 1. Header & Live Intelligence Status Bar */}
      <div className="flex flex-wrap items-center justify-between border-b border-neutral-800 bg-neutral-900/90 px-4 py-3 gap-2">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-tr from-amber-600 to-amber-400 text-neutral-950 font-bold shadow-sm">
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold tracking-tight text-white flex items-center gap-1.5">
                AI Command Center
              </h2>
              <span className="rounded bg-amber-500/10 border border-amber-500/30 px-1.5 py-0.5 text-[10px] font-mono font-medium text-amber-400">
                Ground-Truth Intelligence
              </span>
            </div>
            <p className="text-[11px] text-neutral-400">
              Autonomous reasoning & forensic copilot grounded in live surveillance state
            </p>
          </div>
        </div>

        {/* Live Grounding & Network Indicator (Clickable to open Key Modal) */}
        <div className="flex items-center gap-2">
          {!copilotStatus.online && (
            <button
              type="button"
              id="copilot-retry-btn"
              onClick={(e) => {
                e.stopPropagation();
                fetchCopilotStatus();
              }}
              className="inline-flex items-center gap-1 rounded bg-neutral-800 hover:bg-neutral-700 px-2 py-1 text-[11px] font-mono font-medium text-neutral-300 hover:text-white transition-colors border border-neutral-700/60"
              title="Retry connection to gateway and LLM provider"
            >
              <RefreshCw className={`h-3 w-3 ${isCheckingHealth ? 'animate-spin text-amber-400' : 'text-neutral-400'}`} />
              <span>Retry</span>
            </button>
          )}

          <button
            type="button"
            id="copilot-status-badge"
            onClick={handleOpenKeyModal}
            className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-mono font-medium border cursor-pointer hover:brightness-110 active:scale-95 transition-all shadow-xs ${
              copilotStatus.state === 'online'
                ? 'bg-emerald-950/60 border-emerald-800 text-emerald-300 hover:border-emerald-600'
                : copilotStatus.state === 'starting_up' || copilotStatus.state === 'configuring'
                ? 'bg-blue-950/60 border-blue-800 text-blue-300 hover:border-blue-600'
                : copilotStatus.state === 'invalid_key'
                ? 'bg-rose-950/60 border-rose-800 text-rose-300 hover:border-rose-600'
                : copilotStatus.state === 'gateway_down' || copilotStatus.state === 'network_error' || copilotStatus.state === 'timeout'
                ? 'bg-red-950/60 border-red-800 text-red-300 hover:border-red-600'
                : copilotStatus.state === 'quota_exceeded' ||
                  copilotStatus.state === 'model_unavailable' ||
                  copilotStatus.state === 'inference_failed'
                ? 'bg-purple-950/60 border-purple-800 text-purple-300 hover:border-purple-600'
                : 'bg-amber-950/60 border-amber-800 text-amber-300 hover:border-amber-600'
            }`}
            title={`${copilotStatus.reason} (Click to configure AI key)`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                copilotStatus.state === 'online'
                  ? 'bg-emerald-400 animate-ping'
                  : copilotStatus.state === 'starting_up' || copilotStatus.state === 'configuring'
                  ? 'bg-blue-400 animate-pulse'
                  : copilotStatus.state === 'gateway_down' || copilotStatus.state === 'network_error' || copilotStatus.state === 'timeout'
                  ? 'bg-red-400'
                  : 'bg-amber-400'
              }`}
            />
            <span id="copilot-status-text">
              {copilotStatus.state === 'online'
                ? `Online: ${copilotStatus.provider ? `${copilotStatus.provider} (${copilotStatus.model})` : copilotStatus.model}`
                : copilotStatus.state === 'gateway_down'
                ? 'Gateway Down'
                : copilotStatus.state === 'starting_up'
                ? 'Starting Up...'
                : copilotStatus.state === 'configuring'
                ? 'Configuring Gemini...'
                : copilotStatus.state === 'invalid_key'
                ? 'Offline mode: Invalid API Key'
                : copilotStatus.state === 'quota_exceeded'
                ? 'Offline mode: Quota Exceeded'
                : copilotStatus.state === 'network_error'
                ? 'Offline mode: Network Error'
                : copilotStatus.state === 'model_unavailable'
                ? 'Offline mode: Model Unavailable'
                : copilotStatus.state === 'timeout'
                ? 'Offline mode: Verification Timed Out'
                : copilotStatus.state === 'inference_failed'
                ? 'Offline mode: Inference Failed'
                : 'Offline mode: No API Key'}
            </span>
            <Key className="h-3 w-3 opacity-60 ml-0.5" />
          </button>

          {onToggleDock && (
            <button
              type="button"
              onClick={onToggleDock}
              className="rounded-lg border border-neutral-800 bg-neutral-900 p-1.5 text-neutral-400 hover:text-white transition-colors"
              title={isDocked ? 'Expand to Full View' : 'Dock to Side Panel'}
            >
              {isDocked ? <Maximize2 className="h-4 w-4" /> : <Minimize2 className="h-4 w-4" />}
            </button>
          )}
        </div>
      </div>

      {/* 2. Sub-navigation tabs: Chat | Anomalies & Predictions | Human Decisions Audit */}
      <div className="flex items-center border-b border-neutral-800 bg-neutral-950 px-4 text-xs font-medium">
        <button
          type="button"
          onClick={() => setActiveSubTab('chat')}
          className={`flex items-center gap-1.5 border-b-2 py-2.5 px-3 transition-colors ${
            activeSubTab === 'chat'
              ? 'border-amber-400 text-amber-300 font-semibold'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <Bot className="h-3.5 w-3.5" />
          Interactive Command Console
        </button>

        <button
          type="button"
          onClick={() => setActiveSubTab('anomalies_predictions')}
          className={`flex items-center gap-1.5 border-b-2 py-2.5 px-3 transition-colors ${
            activeSubTab === 'anomalies_predictions'
              ? 'border-amber-400 text-amber-300 font-semibold'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <TrendingUp className="h-3.5 w-3.5" />
          Anomalies & Predictive Intelligence
          {(anomalies.length > 0 || predictions.length > 0) && (
            <span className="rounded-full bg-indigo-950 border border-indigo-700 px-1.5 text-[10px] font-mono text-indigo-300">
              {anomalies.length + predictions.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveSubTab('audit_log')}
          className={`flex items-center gap-1.5 border-b-2 py-2.5 px-3 transition-colors ${
            activeSubTab === 'audit_log'
              ? 'border-amber-400 text-amber-300 font-semibold'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <History className="h-3.5 w-3.5" />
          Human + AI Decision Log
          {decisionAuditLog.length > 0 && (
            <span className="rounded-full bg-emerald-950 border border-emerald-800 px-1.5 text-[10px] font-mono text-emerald-300">
              {decisionAuditLog.length}
            </span>
          )}
        </button>

        <div className="ml-auto flex items-center gap-2 pr-3">
          {cameras.length > 0 && activeCamera && (
            <div className="flex items-center gap-1.5 text-[11px] font-mono text-neutral-400">
              {cameras.length > 1 ? (
                <select
                  id="copilot-camera-select"
                  value={activeCamera.id}
                  onChange={(e) => setSelectedCameraId(e.target.value)}
                  className="rounded border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-200 focus:border-amber-500 focus:outline-none"
                  title="Select active camera/clip for Copilot scope"
                >
                  {cameras.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="hidden sm:inline rounded border border-neutral-800 bg-neutral-900/70 px-2 py-0.5 text-[10px] text-neutral-300">
                  Scope: {activeCamera.name}
                </span>
              )}
            </div>
          )}
          <button
            id="copilot-clear-chat-btn"
            type="button"
            onClick={handleClearChat}
            className="flex items-center gap-1 text-[11px] text-neutral-400 hover:text-amber-400 hover:bg-neutral-900 px-2 py-1 rounded transition-colors"
            title="Start clean conversation session"
          >
            <RotateCcw className="h-3 w-3" />
            New Session
          </button>
        </div>
      </div>

      {/* 3. Main Workspace Area depending on SubTab */}
      <div className="flex-1 overflow-hidden flex flex-col">
        {/* SUBTAB 1: Interactive Command Console */}
        {activeSubTab === 'chat' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            {/* Quick Prompt Chips Ribbon */}
            <div className="border-b border-neutral-800/80 bg-neutral-900/40 px-4 py-2 overflow-x-auto flex items-center gap-1.5 no-scrollbar">
              <span className="text-[11px] font-semibold text-neutral-500 uppercase tracking-wide shrink-0 mr-1 flex items-center gap-1">
                <CornerDownRight className="h-3 w-3" /> Quick Action:
              </span>
              {promptChips.map((chip, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => handleExecuteQuery(chip.query)}
                  className="shrink-0 rounded-full border border-neutral-800 bg-neutral-900/90 hover:bg-neutral-800 hover:border-amber-500/40 px-2.5 py-1 text-[11px] font-medium text-neutral-300 hover:text-amber-300 transition-colors whitespace-nowrap"
                >
                  {chip.label}
                </button>
              ))}
            </div>

            {/* Conversation Feed */}
            <div
              ref={chatScrollRef}
              className="flex-1 overflow-y-auto p-4 space-y-4 text-xs sm:text-sm"
            >
              {messages.map((msg) => {
                const isAi = msg.sender === 'ai';
                const isWelcome = isWelcomeChatMessage(msg);
                const isOnlineProviderSource =
                  msg.source === 'gemini' || msg.source === 'openai_compatible' || msg.source === 'anthropic';

                return (
                  <div
                    key={msg.id}
                    id={msg.id}
                    data-sender={msg.sender}
                    className={`flex items-start gap-3 ${isAi ? 'justify-start' : 'justify-end'}`}
                  >
                    {isAi && (
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30">
                        <Bot className="h-4 w-4" />
                      </div>
                    )}

                    <div
                      data-testid={`chat-bubble-${msg.sender}`}
                      className={`max-w-[88%] sm:max-w-[80%] rounded-xl p-3.5 ${
                        isAi
                          ? 'border border-neutral-800 bg-neutral-900/90 text-neutral-100 shadow-sm'
                          : 'bg-amber-500 text-neutral-950 font-medium'
                      }`}
                    >
                      {/* Attached media preview if present */}
                      {msg.attachment && (
                        <div className="mb-2 rounded-lg overflow-hidden border border-neutral-800 bg-neutral-950 p-2 text-xs">
                          <div className="flex items-center gap-2 mb-1 text-neutral-300 font-mono">
                            <Paperclip className="h-3 w-3 text-amber-400" />
                            <span>{msg.attachment.name}</span>
                          </div>
                          {msg.attachment.type === 'image' && (
                            <img
                              src={msg.attachment.url}
                              alt="Surveillance Attachment"
                              className="max-h-48 rounded object-cover"
                            />
                          )}
                        </div>
                      )}

                      {/* AI Engine & Fallback Status Badge */}
                      {isAi && (
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2 pb-1.5 border-b border-neutral-800/80">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {isWelcome ? (
                              copilotStatus.online ? (
                                <span className="inline-flex items-center gap-1 rounded bg-emerald-950/80 border border-emerald-700/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                                  <Sparkles className="h-2.5 w-2.5 text-emerald-400" />
                                  <span>
                                    {copilotStatus.provider === 'openai_compatible'
                                      ? 'AI Provider'
                                      : copilotStatus.provider === 'anthropic'
                                        ? 'Claude AI'
                                        : 'Gemini AI'}{' '}
                                    {copilotStatus.model ? `(${copilotStatus.model})` : ''} • Online
                                  </span>
                                </span>
                              ) : copilotStatus.state === 'gateway_down' ? (
                                <span className="inline-flex items-center gap-1 rounded bg-red-950/80 border border-red-700/60 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                                  <WifiOff className="h-2.5 w-2.5 text-red-400" />
                                  <span>Gateway Down</span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded bg-amber-950/80 border border-amber-700/60 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                                  <Bot className="h-2.5 w-2.5 text-amber-400" />
                                  <span>
                                    Offline Mode • {copilotStatus.state === 'no_api_key' ? 'No API Key' : copilotStatus.providerStatus || 'Provider Offline'}
                                  </span>
                                </span>
                              )
                            ) : msg.source === 'validation' ? (
                              <span className="inline-flex items-center gap-1 rounded bg-cyan-950/80 border border-cyan-700/60 px-2 py-0.5 text-[10px] font-semibold text-cyan-300">
                                <Clock className="h-2.5 w-2.5 text-cyan-400" />
                                <span>Timestamp / Context Check</span>
                              </span>
                            ) : isOnlineProviderSource ? (
                              <span
                                className="inline-flex items-center gap-1 rounded bg-emerald-950/80 border border-emerald-700/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-300"
                                title={`Provider: ${msg.provider || 'Gemini'} | Model: ${msg.model || 'verified'}`}
                              >
                                <Sparkles className="h-2.5 w-2.5 text-emerald-400" />
                                <span>
                                  {msg.provider === 'openai_compatible'
                                    ? 'AI Provider'
                                    : msg.provider === 'anthropic'
                                      ? 'Claude AI'
                                      : 'Gemini AI'}{' '}
                                  {msg.model ? `(${msg.model})` : ''}
                                </span>
                                <span className="text-emerald-400/80">• Online</span>
                              </span>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 rounded bg-amber-950/80 border border-amber-700/60 px-2 py-0.5 text-[10px] font-semibold text-amber-300"
                                title={`Grounded by Offline Fallback Engine (${msg.failureCategory || msg.reason || 'telemetry'})`}
                              >
                                <Bot className="h-2.5 w-2.5 text-amber-400" />
                                <span>
                                  Offline Mode • Local Fallback{' '}
                                  {msg.failureCategory && msg.failureCategory !== 'NOT_CONFIGURED'
                                    ? `• ${msg.failureCategory}`
                                    : msg.reason
                                      ? `• ${msg.reason}`
                                      : ''}
                                </span>
                              </span>
                            )}
                            {typeof msg.latencyMs === 'number' && (
                              <span
                                data-testid="copilot-latency-badge"
                                className="rounded bg-neutral-900 border border-neutral-800 px-1.5 py-0.5 font-mono text-[10px] text-neutral-300"
                              >
                                {msg.latencyMs}ms
                              </span>
                            )}
                            {Array.isArray(msg.sampledTimestampsSec) && msg.sampledTimestampsSec.length > 1 ? (
                              <span
                                data-testid="copilot-frame-ts-badge"
                                className="rounded bg-neutral-900 border border-neutral-800 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300"
                              >
                                Sampled {msg.sampledTimestampsSec.map((t) => `${t.toFixed(1)}s`).join(', ')}
                              </span>
                            ) : (
                              typeof msg.frameTimestampSec === 'number' && (
                                <span
                                  data-testid="copilot-frame-ts-badge"
                                  className="rounded bg-neutral-900 border border-neutral-800 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300"
                                >
                                  Frame {msg.frameTimestampSec.toFixed(1)}s
                                </span>
                              )
                            )}
                          </div>
                          <span className="font-mono text-[10px] text-neutral-500">
                            {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                          </span>
                        </div>
                      )}

                      {/* Primary Text Content */}
                      {isAi ? (
                        <div className="markdown-body text-neutral-100 text-xs sm:text-sm leading-relaxed space-y-2 [&_h3]:text-sm [&_h3]:font-bold [&_h3]:text-amber-400 [&_h3]:mt-2 [&_ul]:list-disc [&_ul]:pl-4 [&_ol]:list-decimal [&_ol]:pl-4 [&_li]:my-0.5 [&_strong]:text-amber-300 [&_code]:bg-neutral-800 [&_code]:px-1 [&_code]:py-0.5 [&_code]:rounded [&_code]:font-mono [&_code]:text-neutral-200">
                          <Markdown>{msg.text}</Markdown>
                          {msg.isStreaming && (
                            <span className="inline-block w-2 h-4 bg-amber-400 ml-1 animate-pulse align-middle" />
                          )}
                        </div>
                      ) : (
                        <div className="whitespace-pre-wrap leading-relaxed text-neutral-950 font-medium text-xs sm:text-sm">
                          {msg.text}
                        </div>
                      )}

                      {/* Action controls ONLY on actual offline fallback messages (or when key truly absent & offline) */}
                      {isAi && !isWelcome && msg.source === 'fallback' && (
                        <div className="mt-3 pt-2.5 border-t border-neutral-800 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] text-neutral-400">
                            {msg.errorMessage
                              ? `${msg.failureCategory || 'INFERENCE_FAILED'}: ${msg.errorMessage}`
                              : copilotStatus.online
                                ? 'Offline fallback served for this message.'
                                : 'Gemini vision key required for online multimodal visual reasoning'}
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            {msg.retryQuery && (
                              <button
                                type="button"
                                data-testid="copilot-message-retry-btn"
                                onClick={() => handleExecuteQuery(msg.retryQuery)}
                                disabled={isProcessing}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-700 bg-neutral-800 hover:bg-neutral-700 text-neutral-200 px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50"
                              >
                                <RefreshCw className="h-3 w-3" />
                                <span>Retry</span>
                              </button>
                            )}
                            {!copilotStatus.online && (
                              <button
                                type="button"
                                data-testid="copilot-fallback-set-key-btn"
                                id="copilot-fallback-set-key-btn"
                                onClick={handleOpenKeyModal}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-neutral-950 px-3 py-1 text-xs font-semibold shadow-sm transition-colors"
                              >
                                <Key className="h-3 w-3" />
                                <span>Set API key</span>
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                      {isAi && isWelcome && !copilotStatus.online && copilotStatus.state === 'no_api_key' && (
                        <div className="mt-3 pt-2.5 border-t border-neutral-800 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] text-neutral-400">
                            Gemini vision key required for online multimodal visual reasoning
                          </span>
                          <button
                            type="button"
                            data-testid="copilot-fallback-set-key-btn"
                            id="copilot-fallback-set-key-btn"
                            onClick={handleOpenKeyModal}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-neutral-950 px-3 py-1 text-xs font-semibold shadow-sm transition-colors"
                          >
                            <Key className="h-3 w-3" />
                            <span>Set API key</span>
                          </button>
                        </div>
                      )}

                      {/* Structured Investigation Report Card */}
                      {msg.investigationReport && (
                        <div className="mt-3">
                          <InvestigationReportCard
                            report={msg.investigationReport}
                            onAcceptRec={handleAcceptRecommendation}
                            onModifyRec={handleModifyRecommendation}
                            onRejectRec={handleRejectRecommendation}
                            onOpenFullIncident={(incId) => {
                              const found = alerts.find((a) => a.id === incId);
                              if (found && onOpenIncidentModal) onOpenIncidentModal(found);
                            }}
                            onSelectPlate={onSelectPlate}
                          />
                        </div>
                      )}

                      {/* Standalone Explainable Recommendation Card */}
                      {!msg.investigationReport && msg.recommendation && (
                        <div className="mt-3">
                          <ExplainableRecommendationCard
                            recommendation={msg.recommendation}
                            onAccept={handleAcceptRecommendation}
                            onModify={handleModifyRecommendation}
                            onReject={handleRejectRecommendation}
                            onInvestigateIncident={(incId) => {
                              handleExecuteQuery(`Investigate incident ${incId}`);
                            }}
                          />
                        </div>
                      )}

                      {/* Predictive Signals Cards */}
                      {msg.predictiveSignals && msg.predictiveSignals.length > 0 && (
                        <div className="mt-3 space-y-2">
                          {msg.predictiveSignals.map((pred) => (
                            <AIPredictiveCard
                              key={pred.id}
                              prediction={pred}
                              onAcceptPreemptive={(predId) => {
                                handleExecuteQuery(
                                  `Dispatching preemptive patrol to ${pred.cameraName}`
                                );
                              }}
                              onDismissPreemptive={() => {}}
                            />
                          ))}
                        </div>
                      )}

                      {/* Timestamp & Retry Action */}
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <div
                          className={`text-[10px] ${
                            isAi ? 'text-neutral-500' : 'text-neutral-900/80 font-mono'
                          }`}
                        >
                          {new Date(msg.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </div>
                        {isAi && !isWelcome && (
                          <button
                            type="button"
                            onClick={() => {
                              const prevUserMsg = [...messages].slice(0, messages.indexOf(msg)).reverse().find((m) => m.sender === 'user');
                              if (prevUserMsg) {
                                handleExecuteQuery(prevUserMsg.text);
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded bg-neutral-800/80 hover:bg-neutral-800 border border-neutral-700/60 px-2 py-0.5 text-[10px] text-neutral-400 hover:text-amber-300 transition-colors"
                            title="Retry query"
                          >
                            <RotateCcw className="h-2.5 w-2.5" />
                            <span>Retry</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {!isAi && (
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-neutral-800 text-neutral-300">
                        <User className="h-4 w-4" />
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Processing indicator */}
              {isProcessing && (
                <div className="flex items-start gap-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 shadow-sm">
                    <Sparkles className="h-4 w-4 animate-pulse" />
                  </div>
                  <div className="rounded-xl border border-neutral-800 bg-neutral-900/90 px-4 py-2.5 text-xs text-neutral-300 shadow-md flex flex-col gap-1 max-w-sm">
                    <div className="flex items-center gap-2">
                      <span className="relative flex h-2 w-2">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                      </span>
                      <span className="font-medium text-neutral-200">Surveillance Copilot Thinking</span>
                    </div>
                    <p className="text-[11px] text-neutral-400">
                      Analyzing live video frames, tracked entities, and zone telemetry...
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* Input Bar & Controls */}
            <div className="border-t border-neutral-800 bg-neutral-900/90 p-3">
              {/* Attachment Preview Chip */}
              {attachedFile && (
                <div className="mb-2 flex items-center justify-between rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-300">
                  <div className="flex items-center gap-2">
                    <Paperclip className="h-3.5 w-3.5" />
                    <span>Attached: <strong>{attachedFile.name}</strong></span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAttachedFile(null)}
                    className="text-neutral-400 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <form onSubmit={handleSubmit} className="flex items-center gap-2">
                {/* Multimodal Attachment Button */}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,video/*"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  id="ai-attach-file-btn"
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Attach Surveillance Snapshot / Clip for Multi-Modal Analysis"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-neutral-800 bg-neutral-950 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200 transition-colors"
                >
                  <Paperclip className="h-4 w-4" />
                </button>

                {/* Voice Input Button (Web Speech) */}
                <button
                  id="ai-voice-mic-btn"
                  type="button"
                  onClick={handleToggleVoice}
                  title={isListening ? 'Stop Listening' : 'Dictate Query via Microphone'}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                    isListening
                      ? 'border-red-500 bg-red-950 text-red-400 animate-pulse'
                      : 'border-neutral-800 bg-neutral-950 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200'
                  }`}
                >
                  {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>

                {/* Text Command Field */}
                <div className="relative flex-1">
                  <input
                    id="ai-command-input"
                    type="text"
                    value={inputQuery}
                    onChange={(e) => setInputQuery(e.target.value)}
                    placeholder={
                      isListening
                        ? 'Listening to microphone...'
                        : 'Ask your data (e.g. "Show critical alerts", "Investigate event #1", "Why is camera 1 high risk?")...'
                    }
                    disabled={isProcessing}
                    className="w-full rounded-lg border border-neutral-800 bg-neutral-950 px-3.5 py-2 text-xs sm:text-sm text-neutral-100 placeholder:text-neutral-500 focus:border-amber-500 focus:outline-none"
                  />
                </div>

                {/* Submit Button */}
                <button
                  id="ai-command-submit-btn"
                  type="submit"
                  disabled={isProcessing || (!inputQuery.trim() && !attachedFile)}
                  className="flex h-9 px-3.5 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:pointer-events-none text-neutral-950 font-semibold text-xs transition-colors"
                >
                  <span>Execute</span>
                  <Send className="h-3.5 w-3.5" />
                </button>
              </form>
            </div>
          </div>
        )}

        {/* SUBTAB 2: Anomalies & Predictive Intelligence */}
        {activeSubTab === 'anomalies_predictions' && (
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
            <div>
              <h3 className="text-sm font-bold text-neutral-100 flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-indigo-400" />
                Real-Time Anomaly & Predictive Intelligence Engine
              </h3>
              <p className="text-xs text-neutral-400 mt-1">
                Continuous baseline evaluation against historical patterns (time of day, object
                frequencies, and trajectory dynamics). Deviations are surfaced as explainable anomaly
                flags.
              </p>
            </div>

            {/* Predictive Intelligence Section */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-indigo-400 flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5" />
                  Active Predictive Signals ({predictions.length})
                </span>
                <span className="text-[11px] text-neutral-500">Early-warning precursor detection</span>
              </div>

              {predictions.length === 0 ? (
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/50 p-4 text-xs text-neutral-400 text-center">
                  No active escalation precursors detected across current telemetry windows. All
                  motion streams reflect standard probability patterns.
                </div>
              ) : (
                predictions.map((p) => (
                  <AIPredictiveCard
                    key={p.id}
                    prediction={p}
                    onAcceptPreemptive={() => {
                      handleExecuteQuery(
                        `Execute preemptive dispatch to ${p.cameraName} for predicted perimeter risk`
                      );
                      setActiveSubTab('chat');
                    }}
                    onDismissPreemptive={() => {}}
                  />
                ))
              )}
            </div>

            {/* Real-time Anomalies Section */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-amber-400 flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  Surveillance Behavioral Anomalies ({anomalies.length})
                </span>
                <span className="text-[11px] text-neutral-500">
                  Statistical deviations from camera baseline
                </span>
              </div>

              {anomalies.length === 0 ? (
                <div className="rounded-xl border border-neutral-800 bg-neutral-900/50 p-4 text-xs text-neutral-400 text-center">
                  Zero anomalous behavioral deviations detected. All tracked subjects conform to
                  standard zone parameters.
                </div>
              ) : (
                anomalies.map((anom) => <AnomalyCard key={anom.id} anomaly={anom} />)
              )}
            </div>
          </div>
        )}

        {/* SUBTAB 3: Human + AI Decision Log (Audit & Trust Layer) */}
        {activeSubTab === 'audit_log' && (
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
            <div>
              <h3 className="text-sm font-bold text-neutral-100 flex items-center gap-2">
                <History className="h-4 w-4 text-amber-400" />
                Human + AI Collaboration & Decision Audit Trail
              </h3>
              <p className="text-xs text-neutral-400 mt-1">
                Every AI recommendation concludes with an operator decision (Accept / Modify / Reject).
                Full tamper-evident record of AI suggestions vs. human operator determinations.
              </p>
            </div>

            {decisionAuditLog.length === 0 ? (
              <div className="rounded-xl border border-dashed border-neutral-800 bg-neutral-900/40 p-8 text-center text-neutral-400 text-xs">
                No human operator decisions logged in this session yet. When you Accept, Modify, or
                Reject an AI Recommendation, the verifiable outcome will be preserved here for audit
                inspection.
              </div>
            ) : (
              <div className="space-y-3">
                {decisionAuditLog.map((log) => (
                  <div
                    key={log.id}
                    className="rounded-xl border border-neutral-800 bg-neutral-900 p-4 text-xs space-y-2 shadow-md"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-800/80 pb-2">
                      <div className="flex items-center gap-2">
                        {log.decision === 'accepted' ? (
                          <span className="flex items-center gap-1 rounded bg-emerald-950 border border-emerald-800 px-2 py-0.5 text-emerald-400 font-semibold text-[11px]">
                            <CheckCircle2 className="h-3 w-3" /> ACCEPTED
                          </span>
                        ) : log.decision === 'modified' ? (
                          <span className="flex items-center gap-1 rounded bg-amber-950 border border-amber-800 px-2 py-0.5 text-amber-400 font-semibold text-[11px]">
                            <Edit3 className="h-3 w-3" /> MODIFIED
                          </span>
                        ) : (
                          <span className="flex items-center gap-1 rounded bg-red-950 border border-red-800 px-2 py-0.5 text-red-400 font-semibold text-[11px]">
                            <XCircle className="h-3 w-3" /> REJECTED
                          </span>
                        )}
                        <strong className="text-neutral-200">{log.suggestionTitle}</strong>
                      </div>
                      <span className="font-mono text-[11px] text-neutral-500">
                        {new Date(log.timestamp).toLocaleString()}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-neutral-300">
                      <div>
                        <span className="text-neutral-500">AI Suggested Action: </span>
                        <span>{log.recommendedAction}</span>
                      </div>
                      <div>
                        <span className="text-neutral-500">Executed Resolution: </span>
                        <strong className="text-neutral-200">{log.appliedAction}</strong>
                      </div>
                    </div>

                    {log.note && (
                      <div className="rounded bg-neutral-950/60 p-2 text-[11px] text-neutral-400 border border-neutral-800/60 italic">
                        Operator Log Note: &quot;{log.note}&quot; — <span className="text-neutral-500 font-sans not-italic">{log.operator}</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* In-App Gemini API Key Configuration Modal */}
      {isKeyModalOpen && (
        <div
          id="gemini-key-modal-backdrop"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <div
            id="gemini-key-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="gemini-key-modal-title"
            className="w-full max-w-lg rounded-2xl border border-neutral-800 bg-neutral-900 p-6 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4 border-b border-neutral-800 pb-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400">
                  <Key className="h-5 w-5" />
                </div>
                <div>
                  <h3 id="gemini-key-modal-title" className="text-base font-bold text-neutral-100">
                    Gemini API Key Configuration
                  </h3>
                  <p className="text-xs text-neutral-400">
                    Connect Google Gemini for live multimodal vision & streaming chat
                  </p>
                </div>
              </div>
              <button
                type="button"
                id="close-key-modal-btn"
                onClick={handleCancelKeyModal}
                className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-800 hover:text-white transition-colors"
                title={keyModalLoading ? 'Cancel verification and close' : 'Close'}
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Current Status Pill */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-neutral-950 p-3 border border-neutral-800 text-xs">
              <span className="text-neutral-400">Provider Status ({copilotStatus.providerStatus || 'NOT_CONFIGURED'}):</span>
              <div className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 rounded-full ${
                    copilotStatus.online ? 'bg-emerald-400 animate-ping' : 'bg-amber-400'
                  }`}
                />
                <span className={`font-mono font-medium ${copilotStatus.online ? 'text-emerald-400' : 'text-amber-400'}`}>
                  {copilotStatus.online
                    ? `Online: ${copilotStatus.provider ? `${copilotStatus.provider} (${copilotStatus.model})` : copilotStatus.model}`
                    : `Offline (${copilotStatus.reason || 'NO_API_KEY'})`}
                </span>
              </div>
            </div>

            {/* Provider Selector Tabs */}
            <div className="mt-3 flex gap-1 rounded-xl bg-neutral-950 p-1 border border-neutral-800 text-xs">
              {(['gemini', 'openai_compatible', 'anthropic'] as const).map((prov) => (
                <button
                  key={prov}
                  type="button"
                  onClick={() => {
                    setSelectedProvider(prov);
                    setKeyModalError(null);
                    void fetchAvailableModels(false, prov);
                  }}
                  className={`flex-1 rounded-lg py-1.5 font-medium transition-all ${
                    selectedProvider === prov
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  {prov === 'gemini'
                    ? 'Gemini'
                    : prov === 'openai_compatible'
                    ? 'OpenAI / Kimi / Groq'
                    : 'Claude'}
                </button>
              ))}
            </div>

            {selectedProvider === 'gemini' && (
              <p className="mt-3 text-xs text-neutral-300 leading-relaxed">
                Paste an API key from Google AI Studio (both <code className="text-neutral-200">AQ...</code> and{' '}
                <code className="text-neutral-200">AIza...</code> keys supported). Key validation discovers compatible
                models and runs a minimal 1-token inference probe before marking Gemini Online.
              </p>
            )}

            {selectedProvider === 'openai_compatible' && (
              <p className="mt-3 text-xs text-neutral-300 leading-relaxed">
                Supports OpenAI, Moonshot (Kimi), Groq, OpenRouter, or any OpenAI-compatible endpoint. Base URL defaults to OpenAI if blank.
              </p>
            )}

            {selectedProvider === 'anthropic' && (
              <p className="mt-3 text-xs text-neutral-300 leading-relaxed">
                Connect your Anthropic Claude API key for high-precision multimodal surveillance forensics.
              </p>
            )}

            {/* Error Message if any */}
            {keyModalError && (
              <div
                id="key-error-message"
                className="mt-3 flex items-start gap-2.5 rounded-xl border border-red-800/80 bg-red-950/60 p-3 text-xs text-red-200"
              >
                <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
                <div className="flex-1">
                  <span>{keyModalError}</span>
                  <button
                    type="button"
                    id="retry-key-btn"
                    onClick={() => handleSaveKey()}
                    className="ml-2 font-bold underline hover:text-white"
                  >
                    Retry
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleSaveKey} className="mt-4 flex flex-col gap-3">
              {selectedProvider === 'openai_compatible' && (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-neutral-300 mb-1">
                      API Base URL (Optional)
                    </label>
                    <input
                      type="text"
                      value={providerBaseUrl}
                      onChange={(e) => setProviderBaseUrl(e.target.value)}
                      placeholder="https://api.openai.com/v1 (or https://api.moonshot.cn/v1)"
                      className="w-full rounded-xl border border-neutral-700 bg-neutral-950 px-3.5 py-2 text-xs font-mono text-neutral-100 placeholder-neutral-500 focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-neutral-300 mb-1">
                      Model Identifier (Optional)
                    </label>
                    <input
                      type="text"
                      value={providerModel}
                      onChange={(e) => setProviderModel(e.target.value)}
                      placeholder="gpt-4o, moonshot-v1-8k, etc."
                      className="w-full rounded-xl border border-neutral-700 bg-neutral-950 px-3.5 py-2 text-xs font-mono text-neutral-100 placeholder-neutral-500 focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                </>
              )}

              {selectedProvider === 'anthropic' && (
                <div>
                  <label className="block text-xs font-semibold text-neutral-300 mb-1">
                    Model Identifier (Optional)
                  </label>
                  <input
                    type="text"
                    value={providerModel}
                    onChange={(e) => setProviderModel(e.target.value)}
                    placeholder="claude-3-5-sonnet-20241022"
                    className="w-full rounded-xl border border-neutral-700 bg-neutral-950 px-3.5 py-2 text-xs font-mono text-neutral-100 placeholder-neutral-500 focus:border-amber-500 focus:outline-none"
                  />
                </div>
              )}

              {selectedProvider === 'gemini' && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor="gemini-model-select" className="block text-xs font-semibold text-neutral-300">
                      Discovered Gemini Model
                    </label>
                    <button
                      type="button"
                      onClick={() => fetchAvailableModels(true, 'gemini')}
                      disabled={modelsLoading}
                      className="text-[11px] text-amber-400 hover:underline disabled:opacity-50"
                    >
                      {modelsLoading ? 'Refreshing...' : 'Refresh models'}
                    </button>
                  </div>
                  {discoveredModels.length > 0 ? (
                    <select
                      id="gemini-model-select"
                      value={providerModel || discoveredModels[0]?.id || ''}
                      onChange={(e) => handleSelectModel(e.target.value)}
                      disabled={keyModalLoading}
                      className="w-full rounded-xl border border-neutral-700 bg-neutral-950 px-3 py-2 text-xs font-mono text-neutral-100 focus:border-amber-500 focus:outline-none"
                    >
                      {discoveredModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id} {m.recommended ? '(Recommended)' : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <p className="rounded-xl border border-neutral-800 bg-neutral-950 px-3 py-2 text-[11px] text-neutral-400">
                      {modelsError || 'Compatible Gemini models will be discovered automatically when you verify your key.'}
                    </p>
                  )}
                </div>
              )}

              <div>
                <label htmlFor="gemini-api-key-input" className="block text-xs font-semibold text-neutral-300 mb-1.5">
                  {selectedProvider === 'gemini'
                    ? 'Gemini API Key'
                    : selectedProvider === 'openai_compatible'
                    ? 'OpenAI / API Key'
                    : 'Anthropic API Key'}
                </label>
                <div className="relative">
                  <input
                    id="gemini-api-key-input"
                    data-testid="gemini-key-input"
                    type={showKeySecret ? 'text' : 'password'}
                    autoComplete="off"
                    value={keyInputValue}
                    onChange={(e) => setKeyInputValue(e.target.value)}
                    placeholder={
                      selectedProvider === 'gemini'
                        ? 'Paste Gemini key (AQ... or AIza...)'
                        : selectedProvider === 'anthropic'
                        ? 'sk-ant-...'
                        : 'sk-...'
                    }
                    autoFocus
                    className="w-full rounded-xl border border-neutral-700 bg-neutral-950 px-3.5 py-2.5 pr-10 text-xs font-mono text-neutral-100 placeholder-neutral-500 focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                  />
                  <button
                    type="button"
                    data-testid="toggle-key-visibility-btn"
                    onClick={() => setShowKeySecret(!showKeySecret)}
                    className="absolute right-3 top-2.5 text-neutral-400 hover:text-neutral-200"
                    title={showKeySecret ? 'Hide Key' : 'Show Key'}
                  >
                    {showKeySecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-neutral-800 bg-neutral-950/70 px-3 py-2 text-[11px] text-neutral-400">
                {keyModalLoading
                  ? 'Discovering compatible Gemini models (max 10s) and probing real inference (max 25s total). Click Cancel anytime to abort.'
                  : 'Held in Gateway server memory only (never written to PostgreSQL, localStorage, or .env files). Re-enter your key whenever the backend restarts.'}
              </div>

              <div className="mt-2 flex items-center justify-between border-t border-neutral-800 pt-4">
                {(copilotStatus.online || copilotStatus.hasKey || copilotStatus.hasGeminiKey) ? (
                  <button
                    type="button"
                    id="remove-gemini-key-btn"
                    onClick={handleRemoveKey}
                    disabled={keyModalLoading}
                    className="flex items-center gap-1.5 rounded-xl border border-red-900/60 bg-red-950/40 px-3 py-2 text-xs font-medium text-red-400 hover:bg-red-900/40 hover:text-red-300 transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Remove Key</span>
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    id="cancel-gemini-key-btn"
                    onClick={handleCancelKeyModal}
                    className="rounded-xl border border-neutral-700 bg-neutral-800 px-4 py-2 text-xs font-semibold text-neutral-300 hover:bg-neutral-700 transition-colors"
                  >
                    {keyModalLoading ? 'Cancel Verification' : 'Cancel'}
                  </button>
                  <button
                    type="submit"
                    id="save-gemini-key-btn"
                    disabled={keyModalLoading || !keyInputValue.trim()}
                    className="flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-neutral-950 hover:bg-amber-400 transition-colors shadow-md disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {keyModalLoading ? (
                      <>
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                        <span>Verifying...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Save & Connect</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

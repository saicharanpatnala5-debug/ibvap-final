import { describe, it, expect } from 'vitest';
import {
  evaluateRealtimeAnomalies,
  processAICommand,
} from '../src/services/aiCommandCenter';
import {
  generateIncidentReport,
  queryFootageIntelligence,
} from '../src/services/footageIntelligenceEngine';
import { AlertIncident, CameraFeedItem } from '../src/types';
import { FootageAnalysisResult } from '../src/types/intelligence';

describe('Stage 7 — No Fabricated Fallbacks, Confidence Scores, or Handoffs', () => {
  it('derives anomaly confidence strictly from real alert telemetry without hardcoded 84/88/91 values', () => {
    const cam: CameraFeedItem = {
      id: 'cam-s7-1',
      name: 'South Fence',
      sourceType: 'file',
      status: 'active',
      fps: 30,
      resolution: { width: 1280, height: 720 },
      sourceUrl: '/samples/test.mp4',
      isNightMode: true,
      createdAt: Date.now(),
      zones: [],
    };
    const alerts: AlertIncident[] = [
      {
        id: 'al-s7-1',
        cameraId: cam.id,
        cameraName: cam.name,
        timestamp: Date.now(),
        videoTime: 12,
        title: 'Zone Dwell Alert: Person #4 (14s)',
        severity: 'high',
        riskScore: 78,
        riskFactors: [{ id: 'zone_loitering', label: 'Dwell', score: 15, description: 'Lingering inside sector' }],
        objectClass: 'pedestrian',
        objectId: 4,
        confidence: 73,
        ruleType: 'zone_loitering',
        status: 'active',
        auditTrail: [],
      },
    ];

    const { anomalies, predictions } = evaluateRealtimeAnomalies([cam], alerts);
    expect(anomalies.length).toBeGreaterThanOrEqual(2);
    expect(anomalies.every((a) => a.confidence === 73)).toBe(true);
    expect(predictions.length).toBe(1);
    expect(predictions[0].confidence).toBe(73);
    expect(predictions[0].prediction).not.toContain('84%');
  });

  it('never fabricates 00:08–00:13, 00:16, 92/100 or 91/93/89 in Footage Intelligence answers/reports', () => {
    const emptyFootage: FootageAnalysisResult = {
      videoId: 'real-empty-1',
      videoName: 'Empty Perimeter Feed',
      durationSec: 15,
      analyzedFps: 2.5,
      analyzedFramesCount: 37,
      isNightMode: false,
      sceneSummary: 'Zero confirmed entities detected.',
      entities: [],
      activities: [
        {
          id: 'act-real-run',
          entityId: 'PERSON-9',
          entityLabel: 'Person 01',
          activity: 'running',
          startSec: 3,
          endSec: 5,
          formattedRange: '00:03 – 00:05',
          confidence: 76,
          reason: 'Fast traversal observed',
        },
      ],
      interactions: [],
      flaggedEvents: [],
      generatedAt: Date.now(),
    };

    const runAnswer = queryFootageIntelligence('Did anyone run?', emptyFootage);
    expect(runAnswer.answer).toContain('00:03');
    expect(runAnswer.answer).not.toContain('00:08');
    expect(runAnswer.answer).not.toContain('00:09');

    const emptyReport = generateIncidentReport({
      ...emptyFootage,
      activities: [],
    });
    expect(emptyReport.confidenceScores.overallConfidence).toBe(0);
    expect(emptyReport.confidenceScores.entityTrackingConfidence).toBe(0);
  });

  it('does not output fake K72-9LM or 89%/94% detection claims on offline attachment queries', async () => {
    const reply = await processAICommand(
      'Check this attached frame',
      { cameras: [], alerts: [], sessionMemory: { investigationCount: 0 } },
      { name: 'suspect.jpg', type: 'image', url: 'data:image/jpeg;base64,AAA' }
    );
    expect(reply.text).not.toContain('K72-9LM');
    expect(reply.text).not.toContain('Confidence: 89%');
    expect(reply.text).toContain('unavailable');
  });
});

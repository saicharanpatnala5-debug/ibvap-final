import { describe, it, expect } from 'vitest';
import {
  parseRequestedTimestamp,
  isFollowUpCorrection,
  classifyCopilotQuery,
  isWelcomeChatMessage,
  buildClipChatScopeKey,
  extractFrameForTimestampNonDisruptive,
} from '../src/services/copilotGrounding';
import {
  registerCameraFrameProvider,
  unregisterCameraFrameProvider,
  getActiveCameraFrameSnapshot,
} from '../src/services/cameraFrameRegistry';

describe('Task 10.2 Frontend Copilot Grounding Helpers', () => {
  it('parses timestamp queries accurately across seconds, decimals, and MM:SS syntax', () => {
    expect(parseRequestedTimestamp('What happened at 10 seconds?')?.timestampSec).toBe(10);
    expect(parseRequestedTimestamp('What happened at 5.5s?')?.timestampSec).toBe(5.5);
    expect(parseRequestedTimestamp('Describe the scene at 00:10.')?.timestampSec).toBe(10);
    expect(parseRequestedTimestamp('What vehicles were visible at 12 seconds?')?.timestampSec).toBe(12);
    expect(parseRequestedTimestamp('What happened at 01:05.5?')?.timestampSec).toBe(65.5);
    expect(parseRequestedTimestamp('What happened at -3s?')?.timestampSec).toBe(-3);
    expect(parseRequestedTimestamp('How many vehicles and pedestrians were detected?')).toBeNull();
  });

  it('classifies timestamp, follow-up correction, whole-clip, and current-frame intents cleanly', () => {
    expect(classifyCopilotQuery('What happened at 10 seconds?').intent).toBe('timestamp');
    expect(classifyCopilotQuery('This is not accurate information.').intent).toBe('follow_up_correction');
    expect(classifyCopilotQuery('that is wrong').intent).toBe('follow_up_correction');
    expect(classifyCopilotQuery('Explain the whole scene in this clip.').intent).toBe('whole_clip');
    expect(classifyCopilotQuery('How many vehicles and pedestrians were detected?').intent).toBe('whole_clip');
    expect(classifyCopilotQuery('Describe what is visible in the current camera frame.').intent).toBe('current_frame');
    expect(isFollowUpCorrection('This is not accurate information.')).toBe(true);
    expect(isFollowUpCorrection('What happened at 10 seconds?')).toBe(false);
  });

  it('identifies dynamic welcome-* IDs and creates distinct clip scopes when cameras or clips change', () => {
    expect(isWelcomeChatMessage({ id: 'welcome-msg' })).toBe(true);
    expect(isWelcomeChatMessage({ id: 'welcome-1765123456' })).toBe(true);
    expect(isWelcomeChatMessage({ id: 'ai-msg-1765123456', isWelcome: true })).toBe(true);
    expect(isWelcomeChatMessage({ id: 'ai-msg-1765123456' })).toBe(false);

    const camA: any = { id: 'cam-1', name: 'Street A', clipHash: 'aaaa1111bbbb2222' };
    const camB: any = { id: 'cam-2', name: 'Street B', clipHash: 'cccc3333dddd4444' };
    expect(buildClipChatScopeKey(camA, 'run-1')).not.toBe(buildClipChatScopeKey(camB, 'run-2'));
    expect(buildClipChatScopeKey(camA, 'run-1')).not.toBe(buildClipChatScopeKey(camA, 'run-2'));
  });

  it('rejects out-of-range timestamps cleanly without returning a mismatched snapshot', async () => {
    const negRes = await extractFrameForTimestampNonDisruptive({
      sourceUrl: '/api/vision/media/b4fe5506f262a309.mp4',
      clipHash: 'b4fe5506f262a309',
      targetSec: -1,
      knownDurationSec: 17.87,
    });
    expect(negRes.ok).toBe(false);
    expect(negRes.outOfRange).toBe(true);

    const oobRes = await extractFrameForTimestampNonDisruptive({
      sourceUrl: '/api/vision/media/b4fe5506f262a309.mp4',
      clipHash: 'b4fe5506f262a309',
      targetSec: 45,
      knownDurationSec: 17.87,
    });
    expect(oobRes.ok).toBe(false);
    expect(oobRes.outOfRange).toBe(true);
  });

  it('freezes captured frame timestamp at submission time even if underlying camera playback advances', () => {
    let liveVideoTime = 2.3;
    registerCameraFrameProvider('cam-freeze-test', 'Freeze Cam', () => ({
      dataUrl: `data:image/jpeg;base64,${liveVideoTime}`,
      width: 1280,
      height: 720,
      trackedObjects: [{ id: 1, class: 'car', bbox: { x: 0.2, y: 0.3, width: 0.2, height: 0.2 }, confidence: 0.9 } as any],
      isNightMode: false,
      currentTime: liveVideoTime,
    }));

    try {
      const frozen = getActiveCameraFrameSnapshot('cam-freeze-test');
      expect(frozen?.currentTime).toBe(2.3);
      // Playback advances after submission snapshot
      liveVideoTime = 8.9;
      expect(frozen?.currentTime).toBe(2.3);
      const later = getActiveCameraFrameSnapshot('cam-freeze-test');
      expect(later?.currentTime).toBe(8.9);
    } finally {
      unregisterCameraFrameProvider('cam-freeze-test');
    }
  });
});

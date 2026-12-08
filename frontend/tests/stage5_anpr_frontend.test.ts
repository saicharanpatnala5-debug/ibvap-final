import { describe, it, expect } from 'vitest';
import {
  sanitizePlateText,
  determinePlateStatus,
  determineRecognitionState,
} from '../src/services/anprEngine';

describe('Stage 5 Frontend Indian ANPR Consistency', () => {
  it('validates unified Indian and Bharat plate vectors without corrupting valid formats', () => {
    const validVectors = [
      'TN55CZ5446',
      'KA01MW4498',
      'HR51AZ3919',
      'KA03S453',
      'KA51AB130',
      'DL1C123',
      '22BH1234AB',
    ];

    for (const plate of validVectors) {
      const san = sanitizePlateText(plate, 94);
      expect(san.isValidFormat).toBe(true);
      expect(san.plateText).toBe(plate);
      const st = determinePlateStatus(plate, 94);
      expect(st.status).toBe('Valid format');
      expect(determineRecognitionState(plate, 96, 2)).toBe('CONFIRMED');
    }
  });

  it('repairs 3-digit and 7-char optical ambiguities while rejecting synthetic placeholders', () => {
    expect(sanitizePlateText('KA51ABI30', 92).plateText).toBe('KA51AB130');
    expect(sanitizePlateText('0L1C123', 92).plateText).toBe('DL1C123');
    expect(sanitizePlateText('KA51ABK51', 90).isValidFormat).toBe(false);
    expect(determinePlateStatus('KA01MV', 91).status).not.toBe('Valid format');
    expect(determineRecognitionState('UNREADBE', 63, 1)).toBe('UNREADABLE');
  });
});

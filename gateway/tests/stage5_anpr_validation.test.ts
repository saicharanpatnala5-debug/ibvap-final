import { describe, it, expect } from 'vitest';
import { positionAwareCorrection, validateStrictIndianPlate } from '../server';

describe('Stage 5 Gateway Indian ANPR Consistency', () => {
  it('validates 3-digit, 4-digit, and Bharat registrations consistently', () => {
    const validVectors: Array<[string, 'standard' | 'bharat']> = [
      ['TN55CZ5446', 'standard'],
      ['KA01MW4498', 'standard'],
      ['HR51AZ3919', 'standard'],
      ['KA03S453', 'standard'],
      ['KA51AB130', 'standard'],
      ['DL1C123', 'standard'],
      ['22BH1234AB', 'bharat'],
    ];

    for (const [plate, fmt] of validVectors) {
      expect(validateStrictIndianPlate(plate)).toEqual({ isValid: true, formatType: fmt });
      expect(positionAwareCorrection(plate)).toBe(plate);
    }
  });

  it('repairs optical confusions without corrupting 3-digit series letters', () => {
    expect(positionAwareCorrection('KA51ABI30')).toBe('KA51AB130');
    expect(positionAwareCorrection('0L01AB1234')).toBe('DL01AB1234');
    expect(positionAwareCorrection('0L1C123')).toBe('DL1C123');
    expect(validateStrictIndianPlate('KA51ABK51')).toEqual({ isValid: false, formatType: 'invalid' });
    expect(validateStrictIndianPlate('HR51AZ39')).toEqual({ isValid: false, formatType: 'invalid' });
  });
});

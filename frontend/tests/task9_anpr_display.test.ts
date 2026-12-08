import { describe, it, expect } from 'vitest';
import {
  evaluateAnprDisplayDecision,
  isPlaceholderOrGarbledOcr,
  isIncompletePlateCandidate,
} from '../src/services/anprEngine';

describe('Task 9 - Authoritative ANPR Display Integrity', () => {
  it('structurally identifies placeholder / zero-digit OCR garbage without blacklisting', () => {
    expect(isPlaceholderOrGarbledOcr('UNREADBE')).toBe(true);
    expect(isPlaceholderOrGarbledOcr('UNRADEBE')).toBe(true);
    expect(isPlaceholderOrGarbledOcr('NREAULE')).toBe(true);
    expect(isPlaceholderOrGarbledOcr('UNREA61')).toBe(true);
    expect(isPlaceholderOrGarbledOcr('UNBE')).toBe(true);
    expect(isPlaceholderOrGarbledOcr('TN55CZ5446')).toBe(false);
    expect(isPlaceholderOrGarbledOcr('KA01MW4498')).toBe(false);
    expect(isPlaceholderOrGarbledOcr('HR51AZ3919')).toBe(false);
  });

  it('flags truncated prefix and clipped 1-2 digit plate fragments as incomplete candidates', () => {
    expect(isIncompletePlateCandidate('KA01MV')).toBe(true);
    expect(isIncompletePlateCandidate('KA01MW4')).toBe(true);
    expect(isIncompletePlateCandidate('TN55C54')).toBe(true);
    expect(isIncompletePlateCandidate('HR51AZ39')).toBe(true);
    expect(isIncompletePlateCandidate('KA01MV66')).toBe(true);
    expect(isIncompletePlateCandidate('TN55CZ5446')).toBe(false);
    expect(isIncompletePlateCandidate('KA03S453')).toBe(false);
  });

  it('never displays UNREADBE / UNRADEBE / NREAULE even if stale cache flags isReadable=true', () => {
    for (const bad of ['UNREADBE', 'UNRADEBE', 'NREAULE']) {
      const dec = evaluateAnprDisplayDecision({
        plateText: bad,
        confidence: 62.9,
        isReadable: true,
        isValidFormat: false,
        recognitionState: 'UNREADABLE',
      });
      expect(dec.displayMode).toBe('UNREADABLE');
      expect(dec.displayText).toBe('Plate unreadable');
      expect(dec.showCandidateStringAsPlate).toBe(false);
      expect(dec.rawOcrText).toBe(bad);
      expect(dec.isConfirmed).toBe(false);
    }
  });

  it('presents incomplete KA01MV@91.4% as Candidate needs review rather than a recognized plate', () => {
    const dec = evaluateAnprDisplayDecision({
      plateText: 'KA01MV',
      confidence: 91.4,
      isReadable: true,
      isValidFormat: false,
      recognitionState: 'NEEDS_REVIEW',
    });
    expect(dec.displayMode).toBe('CANDIDATE_REVIEW');
    expect(dec.badgeLabel).toBe('Candidate needs review');
    expect(dec.isConfirmed).toBe(false);
    expect(dec.isIncompleteCandidate).toBe(true);
    expect(dec.showCandidateStringAsPlate).toBe(false);
    expect(dec.rawOcrText).toBe('KA01MV');
  });

  it('displays the three confirmed target plates cleanly as Confirmed', () => {
    for (const [plate, conf] of [
      ['TN55CZ5446', 100],
      ['KA01MW4498', 99.8],
      ['HR51AZ3919', 100],
    ] as const) {
      const dec = evaluateAnprDisplayDecision({
        plateText: plate,
        confidence: conf,
        isReadable: true,
        isValidFormat: true,
        recognitionState: 'CONFIRMED',
      });
      expect(dec.displayMode).toBe('CONFIRMED');
      expect(dec.displayText).toBe(plate);
      expect(dec.badgeLabel).toBe('Confirmed');
      expect(dec.isConfirmed).toBe(true);
      expect(dec.showCandidateStringAsPlate).toBe(true);
    }
  });
});

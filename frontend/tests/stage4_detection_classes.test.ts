import { describe, it, expect } from 'vitest';
import { mapBackendOrYoloClass, mapCocoClass } from '../src/services/detectionEngine';

describe('Stage 4 — Detection Class Hierarchy & Mapping Fidelity', () => {
  it('preserves Python AI-Service Indian traffic classes instead of collapsing them to person', () => {
    expect(mapBackendOrYoloClass('two-wheeler')).toBe('two-wheeler');
    expect(mapBackendOrYoloClass('two_wheeler')).toBe('two-wheeler');
    expect(mapBackendOrYoloClass('three-wheeler')).toBe('three-wheeler');
    expect(mapBackendOrYoloClass('auto-rickshaw')).toBe('auto-rickshaw');
    expect(mapBackendOrYoloClass('auto_rickshaw')).toBe('auto-rickshaw');
    expect(mapBackendOrYoloClass('truck/bus')).toBe('truck/bus');
    expect(mapBackendOrYoloClass('pedestrian')).toBe('pedestrian');
    expect(mapBackendOrYoloClass('rider')).toBe('rider');
    expect(mapBackendOrYoloClass('car')).toBe('car');
  });

  it('keeps strict COCO mapping null for unsupported generic strings', () => {
    expect(mapCocoClass('chair')).toBeNull();
    expect(mapCocoClass('car')).toBe('car');
    expect(mapCocoClass('person')).toBe('person');
  });
});

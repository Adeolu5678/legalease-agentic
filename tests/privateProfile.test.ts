import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRIVATE_PROFILE,
  formatDateWithPreference
} from '../src/lib/privateProfile';

describe('privateProfile', () => {
  it('formats dates according to all supported preferences', () => {
    const sampleDate = new Date(2026, 10, 29); // Nov 29, 2026
    expect(formatDateWithPreference(sampleDate, 'YYYY-MM-DD')).toBe(
      '2026-11-29'
    );
    expect(formatDateWithPreference(sampleDate, 'MM/DD/YYYY')).toBe(
      '11/29/2026'
    );
    expect(formatDateWithPreference(sampleDate, 'DD/MM/YYYY')).toBe(
      '29/11/2026'
    );
    expect(formatDateWithPreference(sampleDate, 'DD MMM YYYY')).toBe(
      '29 Nov 2026'
    );
  });

  it('provides clean default profile values', () => {
    expect(DEFAULT_PRIVATE_PROFILE.dateFormat).toBe('YYYY-MM-DD');
    expect(DEFAULT_PRIVATE_PROFILE.signatureDataUrl).toBeNull();
  });
});

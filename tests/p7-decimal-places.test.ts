import { describe, expect, it } from 'vitest';
import { decimalPlaces } from '../apps/api/src/input-validation.js';

describe('decimalPlaces', () => {
  it.each([
    [0, 0], [12, 0], [-3, 0], [1.5, 1], [0.001, 3], [12.34, 2], [1.234, 3], [-0.07, 2],
    [1e-7, 7], [1.5e-7, 8], [1e-9, 9], [2.5e-7, 8],
    [1e21, 0], [1.5e21, 0], [123456789012345680000, 0]
  ])('counts the places of %s as %s', (value, expected) => {
    expect(decimalPlaces(value)).toBe(expected);
  });
  it('treats non-finite numbers as zero places (callers reject them earlier)', () => {
    expect(decimalPlaces(Number.NaN)).toBe(0);
    expect(decimalPlaces(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

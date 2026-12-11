import { describe, expect, it } from 'vitest';
import { calculateTwoPlayerElo } from './elo.js';

describe('calculateTwoPlayerElo', () => {
  it('rewards an upset more than an expected win', () => {
    const upset = calculateTwoPlayerElo(1200, 1300, 1);
    const expectedWin = calculateTwoPlayerElo(1300, 1200, 1);

    expect(upset.expectedA).toBeCloseTo(0.36, 2);
    expect(upset.expectedB).toBeCloseTo(0.64, 2);
    expect(upset.changeA).toBe(20);
    expect(upset.changeB).toBe(-20);
    expect(upset.ratingA).toBe(1220);
    expect(upset.ratingB).toBe(1280);
    expect(expectedWin.changeA).toBe(12);
    expect(expectedWin.changeB).toBe(-12);
  });

  it('keeps the rating total unchanged for a draw', () => {
    const result = calculateTwoPlayerElo(1300, 1200, 0.5);

    expect(result.changeA + result.changeB).toBe(0);
    expect(result.ratingA + result.ratingB).toBe(2500);
    expect(result.changeA).toBe(-4);
  });

  it('does not change equal ratings after a draw', () => {
    const result = calculateTwoPlayerElo(1000, 1000, 0.5);

    expect(result).toMatchObject({
      ratingA: 1000,
      ratingB: 1000,
      changeA: 0,
      changeB: 0,
      expectedA: 0.5,
      expectedB: 0.5,
    });
  });
});

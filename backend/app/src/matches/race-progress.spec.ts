import { describe, expect, it } from 'vitest';
import {
  applyRaceActions,
  calculateProgress,
  createPlayerInputState,
  validateRaceActions,
} from './race-progress.js';

describe('race progress helpers', () => {
  it('accepts valid input actions and rejects malformed batches', () => {
    expect(validateRaceActions([
      { kind: 'type', character: 'c' },
      { kind: 'deleteCharacter' },
    ])).toBe(true);
    expect(validateRaceActions([])).toBe(false);
    expect(validateRaceActions([{ kind: 'type', character: 'cat' }])).toBe(false);
    expect(validateRaceActions([{ kind: 'deleteWord', extra: true }])).toBe(false);
  });

  it('blocks after a wrong character and clears the block on delete', () => {
    const state = createPlayerInputState();

    applyRaceActions(['c', 'a', 't'], state, [
      { kind: 'type', character: 'x' },
      { kind: 'type', character: 'c' },
      { kind: 'deleteCharacter' },
      { kind: 'type', character: 'c' },
    ]);

    expect(state).toMatchObject({ typed: 'c', correctAttempts: 1, mistakes: 2, isBlocked: false });
    expect(calculateProgress(['c', 'a', 't'], state.typed)).toBeCloseTo(33.33, 2);
  });

  it('deletes a character or the preceding word without refunding correct attempts', () => {
    const state = createPlayerInputState();

    applyRaceActions(Array.from('one two'), state, Array.from('one two').map((character) => ({
      kind: 'type' as const,
      character,
    })));
    applyRaceActions(Array.from('one two'), state, [
      { kind: 'deleteCharacter' },
      { kind: 'deleteWord' },
    ]);

    expect(state.typed).toBe('one');
    expect(state.correctAttempts).toBe(7);
  });
});

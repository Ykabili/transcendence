export type RaceAction =
  | { kind: 'type'; character: string }
  | { kind: 'deleteCharacter' }
  | { kind: 'deleteWord' };

export interface PlayerInputState {
  typed: string;
  correctAttempts: number;
  mistakes: number;
  lastProcessedSequence: number;
  lastBatchAt: number;
  isBlocked: boolean;
}

export function createPlayerInputState(): PlayerInputState {
  return {
    typed: '',
    correctAttempts: 0,
    mistakes: 0,
    lastProcessedSequence: 0,
    lastBatchAt: 0,
    isBlocked: false,
  };
}

export function validateRaceActions(actions: unknown): actions is RaceAction[] {
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > 50) {
    return false;
  }

  return actions.every((action: unknown) => {
    if (!isRecord(action) || typeof action.kind !== 'string') return false;

    if (action.kind === 'type') {
      return Object.keys(action).length === 2
        && typeof action.character === 'string'
        && Array.from(action.character).length === 1;
    }

    if (action.kind === 'deleteCharacter' || action.kind === 'deleteWord') {
      return Object.keys(action).length === 1;
    }

    return false;
  });
}

export function applyRaceActions(
  passageCharacters: string[],
  state: PlayerInputState,
  actions: RaceAction[],
): void {
  for (const action of actions) {
    if (action.kind === 'type') {
      applyCharacter(action.character, passageCharacters, state);
      continue;
    }

    if (state.isBlocked) {
      // Backspace first clears the wrong character; it does not erase valid text.
      state.isBlocked = false;
      continue;
    }

    if (action.kind === 'deleteCharacter') {
      state.typed = Array.from(state.typed).slice(0, -1).join('');
    } else {
      // Ctrl+Backspace removes whitespace and then the preceding word.
      state.typed = state.typed.replace(/\s*\S+$/u, '');
    }
  }
}

export function calculateProgress(passageCharacters: string[], typed: string): number {
  if (passageCharacters.length === 0) return 0;
  return Math.min(100, (Array.from(typed).length / passageCharacters.length) * 100);
}

function applyCharacter(
  character: string,
  passageCharacters: string[],
  state: PlayerInputState,
): void {
  if (state.isBlocked) {
    state.mistakes += 1;
    return;
  }

  const nextCharacter = passageCharacters[Array.from(state.typed).length];
  if (character === nextCharacter) {
    state.typed += character;
    state.correctAttempts += 1;
  } else {
    state.isBlocked = true;
    state.mistakes += 1;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

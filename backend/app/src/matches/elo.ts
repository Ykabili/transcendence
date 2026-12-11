const ELO_K_FACTOR = 32;
const ELO_SCALE = 400;

export interface TwoPlayerEloResult {
  ratingA: number;
  ratingB: number;
  expectedA: number;
  expectedB: number;
  changeA: number;
  changeB: number;
}

/** Calculate a zero-sum Elo update for two players. scoreA is 1 for a win, 0 for a loss, or 0.5 for a draw. */
export function calculateTwoPlayerElo(
  ratingA: number,
  ratingB: number,
  scoreA: 0 | 0.5 | 1,
): TwoPlayerEloResult {
  const expectedA = 1 / (1 + 10 ** ((ratingB - ratingA) / ELO_SCALE));
  const expectedB = 1 - expectedA;
  const unroundedChangeA = ELO_K_FACTOR * (scoreA - expectedA);

  // Ratings are stored as integers. Round once, then apply the opposite change
  // to the other player so the total number of rating points stays constant.
  const changeA = Math.sign(unroundedChangeA) * Math.round(Math.abs(unroundedChangeA));
  const changeB = changeA === 0 ? 0 : -changeA;

  return {
    ratingA: ratingA + changeA,
    ratingB: ratingB + changeB,
    expectedA,
    expectedB,
    changeA,
    changeB,
  };
}

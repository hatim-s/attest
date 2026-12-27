/**
 * A score with up to three decimals. A score just short of a whole number keeps its last decimal,
 * so 0.9996 never reads as a perfect 1.
 */
const formatScore = (score: number): string => {
  const rounded = Number(score.toFixed(3));

  if (Number.isInteger(score) || !Number.isInteger(rounded)) return String(rounded);

  return String(rounded + (score > rounded ? 0.001 : -0.001));
};

export { formatScore };

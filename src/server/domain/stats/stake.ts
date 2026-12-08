export function confidenceStake(confidence: string | null | undefined): number {
  if (confidence === "high") return 2;
  if (confidence === "low") return 0.5;
  return 1;
}

export function suggestedProfit(profitUnits: number | null | undefined, confidence: string | null | undefined): number {
  return (profitUnits ?? 0) * confidenceStake(confidence);
}

export function stakeFor(row: object): number {
  if (!("confidence" in row)) return 1;
  return confidenceStake((row as { confidence?: string | null }).confidence);
}

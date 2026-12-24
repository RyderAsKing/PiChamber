export const formatTurnDuration = (durationMs: number): string => {
  const seconds = Math.max(0.1, durationMs / 1000);
  // Rounded before it is split, or 119.6 seconds would be "1m 60s".
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
};

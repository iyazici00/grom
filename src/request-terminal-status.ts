export const requestTerminalOutcomes = [
  "completed",
  "reused",
  "rejected",
  "cancelled",
  "superseded",
  "failed",
] as const;

export type RequestTerminalOutcome = (typeof requestTerminalOutcomes)[number];

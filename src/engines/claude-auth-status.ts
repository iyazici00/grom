export type ClaudeAuthMode = "subscription" | "gateway" | "api_key";

const claudeAuthModes: readonly ClaudeAuthMode[] = Object.freeze([
  "subscription",
  "gateway",
  "api_key",
]);

// The probe receives the expected mode from the coordinator: inferring it from whatever variables
// reached the container would let one credential pass as another.
export function parseClaudeAuthMode(value: string | undefined): ClaudeAuthMode | undefined {
  return claudeAuthModes.find((mode) => mode === value);
}

// Each credential reports a distinct status: the subscription names its type, the gateway only a
// token, and a direct key names the variable it was read from.
export function claudeAuthenticated(
  exitStatus: number | null,
  status: Record<string, unknown>,
  mode: ClaudeAuthMode,
): boolean {
  if (exitStatus !== 0 || status.loggedIn !== true || status.apiProvider !== "firstParty") {
    return false;
  }
  if (mode === "gateway") return status.authMethod === "oauth_token";
  if (mode === "api_key") {
    return status.authMethod === "api_key" && status.apiKeySource === "ANTHROPIC_API_KEY";
  }
  return (
    status.authMethod === "claude.ai" &&
    typeof status.subscriptionType === "string" &&
    status.subscriptionType.length > 0
  );
}

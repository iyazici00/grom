// The gateway and the subscription report different status: the subscription names its type, the gateway only a token.
export function claudeAuthenticated(
  exitStatus: number | null,
  status: Record<string, unknown>,
  gateway: boolean,
): boolean {
  if (exitStatus !== 0 || status.loggedIn !== true || status.apiProvider !== "firstParty") {
    return false;
  }
  if (gateway) return status.authMethod === "oauth_token";
  return (
    status.authMethod === "claude.ai" &&
    typeof status.subscriptionType === "string" &&
    status.subscriptionType.length > 0
  );
}

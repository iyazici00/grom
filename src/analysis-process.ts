class AnalysisInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalysisInputError";
  }
}

function isGitHubCredentialName(name: string): boolean {
  const parts = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const normalized = parts.join("");
  const namesGitHub =
    parts.includes("GH") || parts.includes("GITHUB") || /^(?:GH|GITHUB)/.test(normalized);
  if (!namesGitHub) return false;
  return [
    "APIKEY",
    "APPKEY",
    "AUTH",
    "AUTHORIZATION",
    "BEARER",
    "CONFIG",
    "CREDENTIAL",
    "CREDENTIALS",
    "JWT",
    "KEY",
    "PASSWORD",
    "PAT",
    "PRIVATEKEY",
    "SECRET",
    "TOKEN",
  ].some((part) => normalized.includes(part));
}

function isCredentialLocatorName(name: string): boolean {
  const parts = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  return ["PATH", "FILE", "DIR", "DIRECTORY"].includes(parts.at(-1) ?? "");
}

function isGitHubEnvironmentName(name: string): boolean {
  return /^(?:GH|GITHUB)(?:_|$)/i.test(name);
}

function credentialValues(
  source: Readonly<Record<string, string | undefined>>,
  forbiddenCredentialValues: readonly string[],
): readonly string[] {
  const inferredValues = Object.entries(source)
    .filter(
      ([name, value]) =>
        isGitHubCredentialName(name) && !isCredentialLocatorName(name) && value !== undefined,
    )
    .map(([, value]) => value as string);
  const values = [...inferredValues, ...forbiddenCredentialValues];
  if (values.some((value) => value.length === 0 || value.includes("\0"))) {
    throw new AnalysisInputError("forbidden GitHub credential values are invalid");
  }
  return values;
}

export function assertNoGitHubCredentialMaterial(
  values: readonly string[],
  source: Readonly<Record<string, string | undefined>>,
  forbiddenCredentialValues: readonly string[],
): void {
  const forbiddenValues = credentialValues(source, forbiddenCredentialValues);
  if (
    values.some((value) =>
      forbiddenValues.some(
        (credential) =>
          value === credential || (credential.length >= 8 && value.includes(credential)),
      ),
    )
  ) {
    throw new AnalysisInputError("analysis input contains GitHub credential material");
  }
}

export function createAnalysisEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  allowedNames: readonly string[],
  forbiddenCredentialValues: readonly string[],
): Readonly<Record<string, string>> {
  const uniqueNames = new Set<string>();
  const forbiddenValues = credentialValues(source, forbiddenCredentialValues);
  const environment: Record<string, string> = {};
  for (const name of allowedNames) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || uniqueNames.has(name)) {
      throw new AnalysisInputError("analysis environment allowlist is invalid");
    }
    uniqueNames.add(name);
    if (isGitHubEnvironmentName(name) || isGitHubCredentialName(name)) {
      throw new AnalysisInputError("analysis environment requests a GitHub environment variable");
    }
    const value = source[name];
    if (value === undefined) continue;
    if (
      value.includes("\0") ||
      forbiddenValues.some(
        (credential) =>
          value === credential || (credential.length >= 8 && value.includes(credential)),
      )
    ) {
      throw new AnalysisInputError("analysis environment aliases GitHub credential material");
    }
    environment[name] = value;
  }
  return Object.freeze(environment);
}

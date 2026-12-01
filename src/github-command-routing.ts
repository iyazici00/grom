import { GitHubRestError } from "./github-publication.js";
import type { GitHubRestApi } from "./github-publication.js";
import { resolveRepositoryPermission } from "./github-repository-permission.js";

type GromCommandRoute = "review" | "triage" | "unrecognized";

export function parseGromCommand(raw: string): GromCommandRoute {
  if (raw === "/grom review") return "review";
  if (raw === "/grom triage") return "triage";
  return "unrecognized";
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error(`GitHub ${name} is invalid`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`GitHub ${name} is invalid`);
  return value;
}

function decimal(value: unknown, name: string): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  throw new Error(`GitHub ${name} is invalid`);
}

export async function authorizeReviewCommand(
  api: GitHubRestApi,
  input: { readonly repositoryId: string; readonly actorId: string; readonly actorLogin: string },
): Promise<{ readonly allowed: boolean; readonly permission: string }> {
  const resolution = await resolveRepositoryPermission(api, input);
  if (!resolution.verified) return { allowed: false, permission: resolution.reason };
  const { permission } = resolution.value;
  return { allowed: ["write", "maintain", "admin"].includes(permission), permission };
}

/**
 * An entry of the form `login[bot]#<account id>` binds trust to the immutable account identifier.
 * The schema requires the identifier, so a config without it fails `validate`; otherwise the
 * assistant would silently lose its authority on upgrade. Parsing still returns `null`:
 * a config reader must not assume the config has already been validated.
 */
export function parseConfiguredActor(entry: string): {
  readonly login: string;
  readonly actorId: string | null;
} {
  const at = entry.indexOf("#");
  if (at < 0) return { login: entry, actorId: null };
  return { login: entry.slice(0, at), actorId: entry.slice(at + 1) };
}

/**
 * A configured assistant is authorized by configuration rather than repository permissions, but
 * the live identity check still applies: the account that sent the command must be the one whose
 * identifier the instance owner configured.
 */
export async function verifyConfiguredActorIdentity(
  api: GitHubRestApi,
  input: {
    readonly actorId: string;
    readonly actorLogin: string;
    readonly configuredActorId: string;
  },
): Promise<{ readonly allowed: boolean; readonly permission: string }> {
  // An identity mismatch is a rejection decision, not a failure: an exception thrown here would
  // leave the delivery pending, and a single forged command would block the queue forever.
  // A provider failure stays an exception: it is transient and a retry is appropriate.
  if (input.actorId !== input.configuredActorId) {
    return { allowed: false, permission: "configured_actor_identity_changed" };
  }
  // 404 and 410 are substantive answers: the account with this identifier no longer exists.
  // Propagating them as exceptions would bring back exactly the queue blockage that made an
  // identity mismatch a non-exception. Other failures, including 401 and 403, concern the token
  // and access; treating them as an identity change would irreversibly drop a legitimate command.
  let identity: unknown;
  try {
    identity = await api.request("GET", `/user/${encodeURIComponent(input.configuredActorId)}`);
  } catch (error) {
    if (error instanceof GitHubRestError && (error.status === 404 || error.status === 410)) {
      return { allowed: false, permission: "configured_actor_identity_changed" };
    }
    throw error;
  }
  const user = object(identity, "configured actor identity");
  if (
    decimal(user.id, "configured actor ID") !== input.configuredActorId ||
    string(user.login, "configured actor login") !== input.actorLogin
  ) {
    return { allowed: false, permission: "configured_actor_identity_changed" };
  }
  return { allowed: true, permission: "configured_actor" };
}

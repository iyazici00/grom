import type { GitHubRestApi } from "./github-publication.js";
import { digestJson } from "./engines/contract.js";

export interface VerifiedRepositoryPermission {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly actor: { readonly id: string; readonly login: string };
  readonly permission: string;
}

export type RepositoryPermissionResolution =
  | { readonly verified: true; readonly value: VerifiedRepositoryPermission }
  | {
      readonly verified: false;
      readonly reason: "repository_identity_changed" | "actor_identity_changed";
    };

export type RepositoryIdentityResolution =
  | { readonly verified: true; readonly value: VerifiedRepositoryPermission["repository"] }
  | { readonly verified: false; readonly reason: "repository_identity_changed" };

export type RepositoryActorPermissionResolution =
  | { readonly verified: true; readonly value: VerifiedRepositoryPermission }
  | { readonly verified: false; readonly reason: "actor_identity_changed" };

export function repositoryPermissionDigest(value: VerifiedRepositoryPermission): string {
  return digestJson({
    repository: value.repository,
    actor: value.actor,
    permission: value.permission,
  });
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

export async function resolveRepositoryIdentity(
  api: GitHubRestApi,
  repositoryId: string,
): Promise<RepositoryIdentityResolution> {
  const repository = object(
    await api.request("GET", `/repositories/${encodeURIComponent(repositoryId)}`),
    "repository",
  );
  if (decimal(repository.id, "repository ID") !== repositoryId) {
    return { verified: false, reason: "repository_identity_changed" };
  }
  const owner = string(object(repository.owner, "repository owner").login, "owner login");
  const name = string(repository.name, "repository name");
  return { verified: true, value: { id: repositoryId, owner, name } };
}

export async function resolveRepositoryActorPermission(
  api: GitHubRestApi,
  input: {
    readonly repository: VerifiedRepositoryPermission["repository"];
    readonly actorId: string;
    readonly actorLogin: string;
  },
): Promise<RepositoryActorPermissionResolution> {
  const { repository } = input;
  const permissionResponse = object(
    await api.request(
      "GET",
      `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/collaborators/${encodeURIComponent(input.actorLogin)}/permission`,
    ),
    "collaborator permission",
  );
  const user = object(permissionResponse.user, "collaborator identity");
  if (
    decimal(user.id, "collaborator ID") !== input.actorId ||
    string(user.login, "collaborator login") !== input.actorLogin
  ) {
    return { verified: false, reason: "actor_identity_changed" };
  }
  return {
    verified: true,
    value: {
      repository,
      actor: { id: input.actorId, login: input.actorLogin },
      permission: string(permissionResponse.permission, "collaborator permission"),
    },
  };
}

export async function resolveRepositoryPermission(
  api: GitHubRestApi,
  input: { readonly repositoryId: string; readonly actorId: string; readonly actorLogin: string },
): Promise<RepositoryPermissionResolution> {
  const repository = await resolveRepositoryIdentity(api, input.repositoryId);
  if (!repository.verified) return repository;
  return resolveRepositoryActorPermission(api, {
    repository: repository.value,
    actorId: input.actorId,
    actorLogin: input.actorLogin,
  });
}

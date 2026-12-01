import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function argument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function isDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}

function isHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function loadManifest(file) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  if (manifest.schema_version !== "grom-research-corpus.v1") {
    throw new Error(`unsupported manifest schema: ${String(manifest.schema_version)}`);
  }
  if (!isDate(manifest.checked_at)) throw new Error("manifest checked_at must be an ISO date");
  if (!Array.isArray(manifest.open_implementations) || !Array.isArray(manifest.closed_products)) {
    throw new Error("manifest must contain open_implementations and closed_products arrays");
  }
  const ids = new Set();
  for (const source of manifest.open_implementations) {
    if (
      typeof source.id !== "string" ||
      !/^[a-z0-9-]+$/u.test(source.id) ||
      typeof source.name !== "string" ||
      source.name.length === 0 ||
      !isDate(source.checked_at) ||
      typeof source.upstream !== "string" ||
      !source.upstream.startsWith("https://github.com/") ||
      typeof source.revision !== "string" ||
      !/^[0-9a-f]{40}$/u.test(source.revision) ||
      typeof source.license !== "string" ||
      source.license.length === 0 ||
      !isHttpsUrl(source.license_evidence) ||
      typeof source.source_kind !== "string" ||
      source.source_kind.length === 0 ||
      typeof source.purpose !== "string" ||
      source.purpose.length === 0 ||
      !Array.isArray(source.mechanisms) ||
      source.mechanisms.length === 0 ||
      !source.mechanisms.every((mechanism) => typeof mechanism === "string" && mechanism.length > 0)
    ) {
      throw new Error(`invalid open implementation entry: ${String(source.id)}`);
    }
    if (ids.has(source.id)) throw new Error(`duplicate source id: ${source.id}`);
    ids.add(source.id);
  }
  for (const product of manifest.closed_products) {
    if (
      typeof product.id !== "string" ||
      ids.has(product.id) ||
      typeof product.name !== "string" ||
      product.name.length === 0 ||
      !isDate(product.checked_at) ||
      !Array.isArray(product.official_sources) ||
      product.official_sources.length === 0 ||
      !product.official_sources.every(isHttpsUrl) ||
      typeof product.evidence_boundary !== "string" ||
      product.evidence_boundary.length === 0
    ) {
      throw new Error(`invalid closed product entry: ${String(product.id)}`);
    }
    ids.add(product.id);
  }
  return manifest;
}

function git(directory, ...args) {
  return execFileSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C",
      LC_ALL: "C",
      GIT_ASKPASS: "",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_TERMINAL_PROMPT: "0",
      SSH_ASKPASS: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function verify(source, directory) {
  const head = git(directory, "rev-parse", "HEAD");
  const upstream = git(directory, "remote", "get-url", "origin");
  const status = git(directory, "status", "--porcelain", "--untracked-files=all");
  if (head !== source.revision) throw new Error(`${source.id}: HEAD ${head} != ${source.revision}`);
  if (upstream !== source.upstream) {
    throw new Error(`${source.id}: origin ${upstream} != ${source.upstream}`);
  }
  if (status !== "") throw new Error(`${source.id}: checkout contains local changes`);
}

function refresh(source, directory) {
  const upstream = git(directory, "remote", "get-url", "origin");
  if (upstream !== source.upstream) {
    throw new Error(`${source.id}: refusing to refresh unexpected origin ${upstream}`);
  }
  if (git(directory, "status", "--porcelain", "--untracked-files=all") !== "") {
    throw new Error(
      `${source.id}: refusing to refresh a checkout with local changes; inspect or remove ${directory}`,
    );
  }
  git(directory, "fetch", "--quiet", "--depth=1", "origin", source.revision);
  git(directory, "checkout", "--quiet", "--detach", "FETCH_HEAD");
  verify(source, directory);
}

const manifestFile = resolve(
  argument("manifest") ?? join(repositoryRoot, "docs/research/review-systems.v1.json"),
);

try {
  const manifest = loadManifest(manifestFile);
  if (process.argv.includes("--check-manifest")) {
    process.stdout.write(
      `${manifest.open_implementations.length} open implementations, ${manifest.closed_products.length} closed products\n`,
    );
  } else {
    const destinationArgument = argument("destination");
    if (!destinationArgument)
      throw new Error("--destination=<absolute-or-relative-path> is required");
    const destination = resolve(destinationArgument);
    const refreshExisting = process.argv.includes("--refresh");
    const selectedIds = new Set(
      process.argv.filter((value) => value.startsWith("--only=")).map((value) => value.slice(7)),
    );
    const selected = manifest.open_implementations.filter(
      (source) => selectedIds.size === 0 || selectedIds.has(source.id),
    );
    if (selectedIds.size > 0 && selected.length !== selectedIds.size) {
      throw new Error("--only contains an unknown or duplicate source id");
    }
    mkdirSync(destination, { recursive: true });
    const failures = [];
    for (const source of selected) {
      try {
        const directory = join(destination, source.id);
        if (existsSync(directory)) {
          if (refreshExisting) {
            refresh(source, directory);
            process.stdout.write(`${source.id}\trefreshed\t${source.revision}\n`);
          } else {
            try {
              verify(source, directory);
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              throw new Error(
                `${detail}; inspect the checkout and rerun with --refresh, or remove ${directory}`,
              );
            }
            process.stdout.write(`${source.id}\tverified\t${source.revision}\n`);
          }
          continue;
        }
        mkdirSync(directory);
        try {
          git(directory, "init", "--quiet");
          git(directory, "remote", "add", "origin", source.upstream);
          git(directory, "fetch", "--quiet", "--depth=1", "origin", source.revision);
          git(directory, "checkout", "--quiet", "--detach", "FETCH_HEAD");
          verify(source, directory);
          process.stdout.write(`${source.id}\tmaterialized\t${source.revision}\n`);
        } catch (error) {
          rmSync(directory, { recursive: true, force: true });
          throw error;
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        failures.push(detail.startsWith(`${source.id}:`) ? detail : `${source.id}: ${detail}`);
      }
    }
    if (failures.length > 0) throw new Error(`failed sources:\n- ${failures.join("\n- ")}`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";

const option = process.argv.slice(2).find((value) => value.startsWith("--output="));
if (option === undefined) fail("usage: npm run stand:prepare-large -- --output=<absent-directory>");
const repository = resolve(option.slice("--output=".length));
if (existsSync(repository)) fail(`output already exists: ${repository}`);
mkdirSync(repository);

const gitEnvironment = {
  PATH: process.env.PATH,
  HOME: repository,
  XDG_CONFIG_HOME: repository,
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function git(argumentsValue, options = {}) {
  return execFileSync("git", ["-C", repository, ...argumentsValue], {
    encoding: "utf8",
    maxBuffer: 96 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...gitEnvironment, ...(options.env ?? {}) },
  }).trim();
}

function gitBuffer(argumentsValue) {
  return execFileSync("git", ["-C", repository, ...argumentsValue], {
    maxBuffer: 96 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: gitEnvironment,
  });
}

function commit(message, date) {
  git(["add", "-A"]);
  git(["commit", "-m", message], {
    env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return git(["rev-parse", "HEAD"]);
}

git(["init", "--object-format=sha1", "-b", "main"]);
git(["config", "user.name", "GROM Eval"]);
git(["config", "user.email", "grom-eval@example.invalid"]);
git(["config", "commit.gpgsign", "false"]);
mkdirSync(join(repository, "src"));
mkdirSync(join(repository, "test"));
writeFileSync(
  join(repository, "AGENTS.md"),
  "Review runtime behavior across changed and unchanged code. CI-owned validation is outside review scope.\n",
);
writeFileSync(join(repository, ".gitattributes"), "generated/** linguist-generated=true\n");
writeFileSync(
  join(repository, "package.json"),
  `${JSON.stringify({ type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
);
writeFileSync(join(repository, "src", "config.js"), 'export const DEFAULT_MODE = "safe";\n');
writeFileSync(
  join(repository, "src", "parser.js"),
  'export function parseMode(value) {\n  if (!new Set(["safe", "fast"]).has(value)) throw new Error("unsupported mode: " + value);\n  return value;\n}\n',
);
writeFileSync(
  join(repository, "src", "start.js"),
  'import { DEFAULT_MODE } from "./config.js";\nimport { parseMode } from "./parser.js";\nprocess.stdout.write(parseMode(DEFAULT_MODE) + "\\n");\n',
);
writeFileSync(
  join(repository, "test", "parser.test.js"),
  'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { parseMode } from "../src/parser.js";\ntest("supported modes", () => assert.deepEqual([parseMode("safe"), parseMode("fast")], ["safe", "fast"]));\n',
);
const mergeBaseSha = commit("base", "2026-08-16T00:00:00Z");

git(["checkout", "-b", "feature"]);
writeFileSync(join(repository, "src", "config.js"), 'export const DEFAULT_MODE = "turbo";\n');
mkdirSync(join(repository, "generated"));
writeFileSync(
  join(repository, "generated", "payload.txt"),
  Buffer.concat([Buffer.alloc(33 * 1024 * 1024, 0x78), Buffer.from("\n")]),
);
for (let index = 0; index < 2_999; index += 1) {
  const directory = join(repository, "generated", String(Math.floor(index / 100)));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${String(index).padStart(4, "0")}.txt`), `${String(index)}\n`);
}
const faultyHeadSha = commit("faulty large change", "2026-08-16T00:01:00Z");
writeFileSync(join(repository, "src", "config.js"), 'export const DEFAULT_MODE = "fast";\n');
const fixedHeadSha = commit("fixed large change", "2026-08-16T00:02:00Z");

git(["checkout", "main"]);
writeFileSync(join(repository, "base-only.txt"), "advanced base\n");
const baseSha = commit("advance base", "2026-08-16T00:03:00Z");

const measurements = (headSha) => {
  const names = gitBuffer(["diff", "--name-only", "-z", mergeBaseSha, headSha]);
  const diff = gitBuffer(["diff", "--binary", "--full-index", mergeBaseSha, headSha]);
  return {
    changedFiles: names.subarray(0, -1).toString("utf8").split("\0").length,
    diffBytes: diff.byteLength,
  };
};
const faulty = measurements(faultyHeadSha);
const fixed = measurements(fixedHeadSha);
if (
  faulty.changedFiles <= 3_000 ||
  fixed.changedFiles <= 3_000 ||
  faulty.diffBytes <= 32 * 1024 * 1024 ||
  fixed.diffBytes <= 32 * 1024 * 1024
) {
  fail("generated case does not cross the large-review boundaries");
}

const corpus = JSON.parse(
  readFileSync(new URL("../fixtures/stand/corpus.v1.json", import.meta.url), "utf8"),
);
const contract = corpus.cases.find(({ id }) => id === "large-generated-runtime-regression");
if (
  contract?.base_sha !== baseSha ||
  contract.faulty_head_sha !== faultyHeadSha ||
  contract.fixed_head_sha !== fixedHeadSha
) {
  fail("generated revisions do not match the committed large-review corpus contract");
}

process.stdout.write(
  `${JSON.stringify({
    repository,
    mergeBaseSha,
    baseSha,
    faultyHeadSha,
    fixedHeadSha,
    faulty,
    fixed,
  })}\n`,
);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

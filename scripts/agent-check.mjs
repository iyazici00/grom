#!/usr/bin/env node
// Checks the agent contract layer: document budget, required files, allowed root Markdown files,
// and verifies that extracted sections do not leak back into contract docs.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const fail = (message) => failures.push(message);
const ok = (message) => process.stdout.write(`OK: ${message}\n`);
const read = (path) => readFileSync(join(root, path), "utf8");
const bytes = (path) => statSync(join(root, path)).size;

// Codex silently truncates project docs at 32768 bytes mid-file; 20480 leaves headroom for nested AGENTS.md files.
const codexBudget = 20_480;
const codexWarn = 16_384;

const required = [
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  "CONSTITUTION.md",
  "docs/product/review-invariants.md",
  ".grom/grom.yaml",
  ".github/workflows/ci.yml",
];

const allowedRootMarkdown = new Set([
  ...required.filter((path) => /^[^/]+\.md$/.test(path)),
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "ROADMAP.md",
]);

// Sections moved to dedicated documents; duplicating their headings or archive paths in contract files is forbidden.
const removedSections = ["## Current frontier", "## Review invariants", "docs/live/layer-"];

for (const path of required) {
  if (existsSync(join(root, path))) ok(`${path} present`);
  else fail(`missing required file ${path}`);
}

const agents = read("AGENTS.md");
const agentsBytes = bytes("AGENTS.md");
if (agentsBytes > codexBudget) {
  fail(`AGENTS.md is ${agentsBytes} B (budget ${codexBudget}; Codex truncates silently at 32768)`);
} else if (agentsBytes > codexWarn) {
  process.stdout.write(`WARN: AGENTS.md is ${agentsBytes} B (budget ${codexBudget})\n`);
} else {
  ok(`AGENTS.md is ${agentsBytes} B / ${codexBudget} B`);
}

// Codex does not expand @-imports, so imported rules would bind Claude while silently bypassing Codex.
if (/^\s*@/m.test(agents)) fail("AGENTS.md contains an @-import; Codex will not expand it");
else ok("AGENTS.md has no @-imports");

const claude = read("CLAUDE.md");
const claudeLines = claude.split("\n").length;
if (claudeLines > 25) fail(`CLAUDE.md is ${claudeLines} lines; adapter must stay thin`);
else ok(`CLAUDE.md is thin (${claudeLines} lines)`);
if (!claude.split("\n").includes("@AGENTS.md")) fail("CLAUDE.md does not import @AGENTS.md");
else ok("CLAUDE.md imports @AGENTS.md");

const contractDocuments = ["AGENTS.md", "CLAUDE.md", "CONSTITUTION.md"];
const returned = removedSections.flatMap((section) =>
  contractDocuments
    .filter((path) => read(path).includes(section))
    .map((path) => `${path}: ${section}`),
);
if (returned.length > 0) fail(`contract references moved sections: ${returned.join("; ")}`);
else ok("contract documents do not duplicate moved sections");

const version = JSON.parse(read("package.json")).version;
if (!read("README.md").includes(version))
  fail(`README.md does not mention current version ${version}`);
else ok(`README.md matches version ${version}`);

const scripts = JSON.parse(read("package.json")).scripts ?? {};
if (!/scripts\/agent-check\.mjs/.test(scripts["agent:check"] ?? "")) {
  fail("package.json does not declare agent:check");
} else {
  ok("package.json declares agent:check");
}

// `git check-ignore` reads global ~/.config/git/ignore and gives false confidence across machines.
if (!read(".gitignore").split("\n").includes(".claude/settings.local.json")) {
  fail(".claude/settings.local.json is not ignored by repository .gitignore");
} else {
  ok(".claude/settings.local.json is ignored by repository .gitignore");
}

if (!read("docs/product/review-invariants.md").includes("(Constitution §")) {
  fail("review invariants do not cite Constitution articles: deduplication regressed");
} else {
  ok("review invariants cite Constitution articles");
}

const tracked = new Set(
  execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean),
);
const strayRoot = [...tracked].filter(
  (path) => /^[^/]+\.md$/.test(path) && !allowedRootMarkdown.has(path),
);
if (strayRoot.length > 0) fail(`unexpected root Markdown files: ${strayRoot.join(", ")}`);
else ok("no unexpected root Markdown files");

for (const message of failures) process.stdout.write(`FAIL: ${message}\n`);
process.stdout.write(
  failures.length === 0
    ? "\nagent-check: all green.\n"
    : `\nagent-check: ${failures.length} issue(s).\n`,
);
if (failures.length > 0) process.exitCode = 1;

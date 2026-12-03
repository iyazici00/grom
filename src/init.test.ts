import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";
import { initializeGrom } from "./init.js";

// `_PATH` variables point to files, while `HOME`/`DIRECTORY` point to host directories. Optional
// subscription homes are commented out but must still name directories that init created.
const stateDirectoryVariables = /^(?:# )?GROM_[A-Z_]*(?:HOME|DIRECTORY)=(.+)$/gm;

test("init creates every state directory its .env.example declares", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const dataDirectory = resolve(root, "data");
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const declared: string[] = [];
    for (const match of example.matchAll(stateDirectoryVariables)) {
      const value = match[1];
      if (value !== undefined) declared.push(value);
    }
    assert.ok(declared.length >= 2, `declared state directories: ${String(declared.length)}`);
    for (const path of declared) {
      assert.ok(path.startsWith(`${dataDirectory}/`), path);
      assert.ok(statSync(path).isDirectory(), path);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init compose runs grom under an init that reaps orphaned git daemons", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    assert.match(readFileSync(resolve(root, "compose.yaml"), "utf8"), /^ {4}init: true$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init config selects API-key credentials for both providers and resolves", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const text = readFileSync(resolve(root, "config/grom.yaml"), "utf8");
    const { config } = resolveGromConfig(parseGromConfig(text), undefined);
    assert.equal(config.engine.providers.codex.enabled, true);
    assert.equal(config.engine.providers.codex.credential, "api_key");
    assert.equal(config.engine.providers.claude.enabled, false);
    assert.equal(config.engine.providers.claude.credential, "api_key");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init environment example leads with provider API keys and keeps homes optional", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const settings = example
      .split("\n")
      .filter((line) => /^(?:# )?[A-Z][A-Z0-9_]*=/u.test(line))
      .map((line) => line.replace(/^# /u, "").split("=")[0]);
    assert.deepEqual(settings.slice(0, 2), ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]);
    assert.match(example, /^OPENAI_API_KEY=$/m);
    assert.match(example, /^# ANTHROPIC_API_KEY=$/m);
    assert.match(example, /^# GROM_CODEX_HOME=.+$/m);
    assert.match(example, /^# GROM_CLAUDE_HOME=.+$/m);
    assert.doesNotMatch(example, /^GROM_(?:CODEX|CLAUDE)_HOME=/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

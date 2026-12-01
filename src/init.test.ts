import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { initializeGrom } from "./init.js";

// `_PATH` variables point to files, while `HOME`/`DIRECTORY` point to host directories.
const stateDirectoryVariables = /^GROM_[A-Z_]*(?:HOME|DIRECTORY)=(.+)$/gm;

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

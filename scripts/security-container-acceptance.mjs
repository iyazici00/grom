import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const workspace = process.cwd();
assert.equal(workspace.includes(","), false, "workspace path cannot contain a comma");

const dockerfile = `FROM docker:29.1.3-cli@sha256:4fa0ee1f3a7e4354c4ea34558b6d4ee32859baf4973d4c8ccc8e7fe3dd730c04 AS docker_cli
FROM node:24-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
`;
const build = spawnSync("docker", ["build", "--quiet", "-"], {
  encoding: "utf8",
  input: dockerfile,
  stdio: ["pipe", "pipe", "inherit"],
});
assert.equal(build.status, 0, "failed to build the pinned security acceptance runner");
const runnerImage = build.stdout.trim();
assert.match(runnerImage, /^sha256:[a-f0-9]{64}$/);

const run = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "--env",
    "GROM_SECURITY_CONTAINER_ACCEPTANCE=1",
    "--env",
    `GROM_SECURITY_HOST_UID=${String(process.getuid())}`,
    "--env",
    `GROM_SECURITY_HOST_GID=${String(process.getgid())}`,
    "--mount",
    `type=bind,src=${workspace},dst=${workspace}`,
    "--mount",
    "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
    "--workdir",
    workspace,
    runnerImage,
    "node",
    "--test",
    "--test-name-pattern=analysis container",
    "dist/security-acceptance.test.js",
  ],
  { stdio: "inherit" },
);
assert.equal(run.status, 0, "security container acceptance failed");

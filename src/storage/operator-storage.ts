import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

function openReadOnly(path: string): Database.Database {
  return new Database(path, { readonly: true, fileMustExist: true });
}

export function verifyDatabasePath(path: string): {
  readonly quickCheck: string;
  readonly foreignKeyViolations: number;
} {
  const database = openReadOnly(path);
  try {
    const quickCheck = String(database.pragma("quick_check", { simple: true }));
    const foreignKeyViolations = (database.pragma("foreign_key_check") as unknown[]).length;
    if (quickCheck !== "ok" || foreignKeyViolations !== 0) {
      throw new Error("SQLite integrity validation failed");
    }
    return { quickCheck, foreignKeyViolations };
  } finally {
    database.close();
  }
}

export function readSupportBundle(path: string, runId: string): unknown {
  const database = openReadOnly(path);
  try {
    const run = database
      .prepare(`SELECT id, workflow, installation_id AS installationId,
      repository_id AS repositoryId, subject_number AS subjectNumber, state, reason_code AS reasonCode,
      base_sha AS baseSha, head_sha AS headSha, merge_base_sha AS mergeBaseSha,
      policy_hash AS policyHash, configuration_hash AS configurationHash, verdict,
      project_key AS projectKey, project_source_sha AS projectSourceSha,
      project_schema_digest AS projectSchemaDigest,
      project_manifest_digest AS projectManifestDigest,
      project_resolution_digest AS projectResolutionDigest,
      project_ownership_reason AS projectOwnershipReason,
      (SELECT disposition FROM issue_analysis_results
        WHERE delivery_id = runs.delivery_id AND run_id = runs.id) AS analysisDisposition,
      created_at_ms AS createdAtMs, completed_at_ms AS completedAtMs FROM runs WHERE id = ?`)
      .get(runId);
    if (run === undefined) throw new Error(`run ${runId} was not found`);
    const deliveries = database
      .prepare(`SELECT delivery.id,
      delivery.github_delivery_id AS githubDeliveryId, delivery.event_name AS eventName,
      delivery.action, delivery.disposition, delivery.reason_code AS reasonCode
      FROM deliveries AS delivery WHERE delivery.id = (SELECT delivery_id FROM runs WHERE id = ?)
      OR delivery.surviving_run_id = ? ORDER BY delivery.received_at_ms`)
      .all(runId, runId);
    const invocations = database
      .prepare(`SELECT id, workflow, state, attempt_id AS attemptId,
      quota_visibility AS quotaVisibility, usage_version AS usageVersion,
      usage_json AS usageJson,
      response_digest AS responseDigest, failure_code AS failureCode,
      reserved_at_ms AS reservedAtMs, finished_at_ms AS finishedAtMs
      FROM model_invocations WHERE run_id = ? ORDER BY reserved_at_ms`)
      .all(runId);
    const attempts = database
      .prepare(`SELECT id, attempt_number AS attemptNumber, role, state,
      failure_class AS failureClass, reason_code AS reasonCode,
      engine_failure_code AS engineFailureCode, operator_diagnostic AS operatorDiagnostic,
      provider_retry_after_ms AS providerRetryAfterMs, retry_after_ms AS retryAfterMs,
      usage_json AS usageJson, result_digest AS resultDigest,
      created_at_ms AS createdAtMs, started_at_ms AS startedAtMs,
      finished_at_ms AS finishedAtMs
      FROM attempts WHERE run_id = ? ORDER BY attempt_number`)
      .all(runId);
    const publications = database
      .prepare(`SELECT publication.id, publication.kind,
      publication.state, publication.github_artifact_id AS githubArtifactId,
      publication.head_sha AS headSha, outbox.state AS outboxState,
      outbox.attempt_count AS attemptCount,
      outbox.authority_failure_count AS authorityFailureCount
      FROM publications AS publication JOIN publication_outbox AS outbox
      ON outbox.publication_id = publication.id WHERE publication.run_id = ?
      ORDER BY publication.kind`)
      .all(runId);
    const validationFailureRow = database
      .prepare(
        `SELECT stage, issues_json AS issuesJson, recorded_at_ms AS recordedAtMs
        FROM review_validation_failures WHERE run_id = ?`,
      )
      .get(runId) as
      | { readonly stage: string; readonly issuesJson: string; readonly recordedAtMs: number }
      | undefined;
    const validationFailure =
      validationFailureRow === undefined
        ? null
        : {
            stage: validationFailureRow.stage,
            issues: JSON.parse(validationFailureRow.issuesJson) as unknown,
            recordedAtMs: validationFailureRow.recordedAtMs,
          };
    const passRejections = (
      database
        .prepare(
          `SELECT attempt_id AS attemptId, pass_number AS passNumber, reason_code AS reasonCode,
          detail_json AS detailJson, recorded_at_ms AS recordedAtMs
          FROM review_pass_rejections WHERE run_id = ? ORDER BY attempt_id, pass_number`,
        )
        .all(runId) as readonly {
        readonly attemptId: string;
        readonly passNumber: number;
        readonly reasonCode: string;
        readonly detailJson: string;
        readonly recordedAtMs: number;
      }[]
    ).map(({ detailJson, ...row }) => ({ ...row, detail: JSON.parse(detailJson) as unknown }));
    const policyCitationQuarantines = (
      database
        .prepare(
          `SELECT quarantine.finding_id AS findingId, finding.local_id AS findingLocalId,
          quarantine.reason_code AS reasonCode, quarantine.recorded_at_ms AS recordedAtMs
          FROM policy_citation_quarantines AS quarantine
          JOIN findings AS finding ON finding.run_id = quarantine.run_id
            AND finding.id = quarantine.finding_id
          WHERE quarantine.run_id = ? ORDER BY finding.local_id`,
        )
        .all(runId) as readonly {
        readonly findingId: string;
        readonly findingLocalId: string;
        readonly reasonCode: string;
        readonly recordedAtMs: number;
      }[]
    ).map((quarantine) => ({
      ...quarantine,
      evidence: database
        .prepare(
          `SELECT evidence_index AS evidenceIndex, source, content_digest AS contentDigest,
          claim, digest_known AS digestKnown, path_matched AS pathMatched
          FROM policy_citation_quarantine_evidence
          WHERE run_id = ? AND finding_id = ? ORDER BY evidence_index`,
        )
        .all(runId, quarantine.findingId),
    }));
    return {
      version: "grom-support-bundle.v5",
      redacted: true,
      kind: "workflow_run",
      run,
      deliveries,
      attempts,
      invocations,
      publications,
      validationFailure,
      passRejections,
      policyCitationQuarantines,
    };
  } finally {
    database.close();
  }
}

async function copyVerifiedDatabase(sourcePath: string, output: string): Promise<string> {
  const target = resolve(output);
  if (existsSync(target)) throw new Error("database output already exists");
  verifyDatabasePath(sourcePath);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const source = openReadOnly(sourcePath);
  try {
    await source.backup(target);
  } finally {
    source.close();
  }
  chmodSync(target, 0o600);
  verifyDatabasePath(target);
  return target;
}

export async function backupDatabasePath(source: string, output: string): Promise<string> {
  return copyVerifiedDatabase(source, output);
}

export async function restoreDatabasePath(input: string, output: string): Promise<string> {
  return copyVerifiedDatabase(resolve(input), output);
}

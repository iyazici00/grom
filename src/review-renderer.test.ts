import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewVerdict } from "./review-policy.js";
import type { ReviewFindingV5 } from "./review-validation.js";
import {
  createReviewPublicationPlan,
  type ReviewCheckConclusion,
  type ReviewPublicationEvent,
  reviewAgentName,
} from "./review-renderer.js";
import {
  createTestReviewCase,
  type TestReviewCase,
  testDigest,
  testEvidence,
  testFinding,
  testReviewPolicy,
} from "./review-workflow.test-helper.js";
import type { PriorSubjectFinding, PriorSubjectPoint } from "./storage/repository.js";

const presentation = {
  language: "en" as const,
  visualStyle: "restrained" as const,
  openedDocuments: [] as const,
  linkedIssue: null,
};

function caseFor(verdict: ReviewVerdict): TestReviewCase {
  const policy = testReviewPolicy();
  if (verdict === "CHANGES_REQUIRED") {
    const item = testEvidence("evidence-blocker");
    return createTestReviewCase({
      policy,
      evidence: [item],
      findings: [
        testFinding(
          "blocking-finding",
          { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
          [item],
        ),
      ],
    });
  }
  if (verdict === "CHANGES_SUGGESTED") {
    return createTestReviewCase({
      policy,
      findings: [
        {
          ...testFinding(
            "suggested-finding",
            { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
            [],
          ),
          actionability: "suggested",
        },
      ],
    });
  }
  if (verdict === "NO_BLOCKERS") {
    return createTestReviewCase({
      policy,
      findings: [
        {
          ...testFinding(
            "informational-finding",
            { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
            [],
          ),
          actionability: "informational",
        },
      ],
    });
  }
  return createTestReviewCase({
    policy,
    materialCoverageComplete: verdict !== "INSUFFICIENT_EVIDENCE",
  });
}

function planWithEffort(reviewCase: TestReviewCase, engineEffort: "medium" | "high" | "xhigh") {
  return createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation,
    engineEffort,
  });
}

function plan(reviewCase: TestReviewCase) {
  return createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation,
  });
}

test("the review signature names the credential channel instead of the raw mode", () => {
  const table: readonly [string, string, string][] = [
    ["codex-subscription", "openai_api_key", "codex (API key)"],
    ["claude-subscription", "claude_api_key", "claude (API key)"],
    ["codex-subscription", "chatgpt_subscription", "codex (subscription)"],
    ["claude-subscription", "claude_subscription_oauth", "claude (subscription)"],
    ["claude-subscription", "claude_gateway", "claude (gateway)"],
  ];
  for (const [adapter, credentialMode, expected] of table) {
    assert.equal(reviewAgentName({ adapter, credential_mode: credentialMode }), expected);
  }
});

test("every new publication is a shadow COMMENT", () => {
  const table: readonly [ReviewVerdict, ReviewPublicationEvent, ReviewCheckConclusion][] = [
    ["CLEAN", "COMMENT", "success"],
    ["NO_BLOCKERS", "COMMENT", "success"],
    ["CHANGES_REQUIRED", "COMMENT", "action_required"],
    ["CHANGES_SUGGESTED", "COMMENT", "neutral"],
    ["INSUFFICIENT_EVIDENCE", "COMMENT", "failure"],
  ];
  for (const [verdict, event, conclusion] of table) {
    const outcome = plan(caseFor(verdict));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) continue;
    assert.equal(outcome.value.verdict, verdict);
    assert.equal(outcome.value.review.event, event);
    assert.equal(outcome.value.checkRun.conclusion, conclusion);
    assert.match(outcome.value.checkRun.title, /^GROM: (?:✅|💬|⛔|⚠️)/u);
    assert.doesNotMatch(JSON.stringify(outcome.value), /APPROVE/);
  }
});

test("enforce publication mode maps verdicts to APPROVE and REQUEST_CHANGES", () => {
  const table: readonly [ReviewVerdict, ReviewPublicationEvent, ReviewCheckConclusion][] = [
    ["CLEAN", "APPROVE", "success"],
    ["NO_BLOCKERS", "APPROVE", "success"],
    ["CHANGES_SUGGESTED", "APPROVE", "neutral"],
    ["CHANGES_REQUIRED", "REQUEST_CHANGES", "action_required"],
    ["INSUFFICIENT_EVIDENCE", "REQUEST_CHANGES", "failure"],
  ];
  for (const [verdict, event, conclusion] of table) {
    const reviewCase = caseFor(verdict);
    const outcome = createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      publicationMode: "enforce",
      presentation,
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) continue;
    assert.equal(outcome.value.verdict, verdict);
    assert.equal(outcome.value.review.event, event);
    assert.equal(outcome.value.checkRun.conclusion, conclusion);
  }
});

test("a question for the reader appears in the review body without changing the verdict", () => {
  const outcome = plan(
    createTestReviewCase({
      humanReviewNeeds: [
        {
          area: "Behavioural analytics without a banner",
          reason: "Code review cannot establish who is authorized to allow it",
        },
      ],
    }),
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.verdict, "CLEAN");
  assert.match(outcome.value.review.body, /Needs a person/u);
  assert.match(outcome.value.review.body, /who is authorized to allow it/u);
});

test("a custom review template must render a question for the reader", () => {
  const reviewCase = createTestReviewCase({
    humanReviewNeeds: [
      {
        area: "Behavioural analytics without a banner",
        reason: "Code review cannot establish who is authorized to allow it",
      },
    ],
  });
  const withTemplate = (template: string) =>
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: { ...presentation, template },
    });
  assert.equal(withTemplate("Review {{grom_marker}}").ok, false);
  const published = withTemplate("Review {{human_review_needs}} {{grom_marker}}");
  assert.equal(published.ok, true);
  if (!published.ok) return;
  assert.match(published.value.review.body, /who is authorized to allow it/u);
});

test("inline findings show typed actionability in both output languages", () => {
  const findings = [
    ["informational", 40],
    ["suggested", 41],
    ["required", 42],
  ].map(([actionability, line]) => ({
    ...testFinding(
      String(actionability),
      {
        type: "diff" as const,
        path: "src/publisher.ts",
        side: "RIGHT" as const,
        line: Number(line),
      },
      [],
    ),
    actionability: actionability as "informational" | "suggested" | "required",
  }));
  const reviewCase = createTestReviewCase({ findings });
  const english = plan(reviewCase);
  const russian = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: { ...presentation, language: "ru" },
  });
  assert.equal(english.ok, true);
  assert.equal(russian.ok, true);
  if (!english.ok || !russian.ok) return;
  const englishBodies = english.value.review.inlineComments.map(({ body }) => body).join("\n");
  const russianBodies = russian.value.review.inlineComments.map(({ body }) => body).join("\n");
  for (const label of ["Information", "Suggested change", "Required change"]) {
    assert.match(englishBodies, new RegExp(`\\*\\*${label}\\*\\*`, "u"));
  }
  for (const label of ["Сведения", "Желательно исправить", "Нужно исправить"]) {
    assert.match(russianBodies, new RegExp(`\\*\\*${label}\\*\\*`, "u"));
  }
  assert.equal(english.value.checkRun.title, "GROM: ⛔ Changes required");
  assert.equal(russian.value.checkRun.title, "GROM: ⛔ Нужны изменения");
});

test("an inline finding title keeps code spans as code", () => {
  const finding = testFinding(
    "code",
    { type: "diff", path: "src/order.ts", side: "RIGHT", line: 7 },
    [],
    "Ордер ниже `min_target_amount` уходит в вывод_сразу, а `a<b` нет",
  );
  const result = plan(createTestReviewCase({ findings: [finding] }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const [comment] = result.value.review.inlineComments;
  assert.ok(
    comment?.body.includes("Ордер ниже `min_target_amount` уходит в вывод\\_сразу, а `a<b` нет**"),
  );
});

test("Review publication does not treat unreferenced evidence as used", () => {
  const viewedUrl = "https://docs.example/viewed";
  const viewed = testEvidence(viewedUrl, "inference");
  const reviewCase = createTestReviewCase({
    evidence: [viewed],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation,
    toolTrace: [
      {
        ordinal: 0,
        callId: "web-search",
        tool: "web_search",
        argumentsDigest: `sha256:${"a".repeat(64)}`,
        responseDigest: `sha256:${"b".repeat(64)}`,
        success: true,
        observation: {
          evidenceId: "tool:web-search",
          contentDigest: `sha256:${"c".repeat(64)}`,
          retrievedAtMs: 1,
          web: { kind: "search", query: "Node.js 24" },
        },
      },
      {
        ordinal: 1,
        callId: "web-viewed",
        tool: "web_open",
        argumentsDigest: `sha256:${"a".repeat(64)}`,
        responseDigest: `sha256:${"b".repeat(64)}`,
        success: true,
        observation: {
          evidenceId: viewedUrl,
          web: { kind: "open", url: viewedUrl },
        },
      },
    ],
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.match(outcome.value.review.body, /<summary>External sources<\/summary>/u);
  assert.match(outcome.value.review.body, /Searched: Node\\\.js 24\./u);
  assert.match(outcome.value.review.body, /viewed but not used in the result/u);
  assert.doesNotMatch(outcome.value.review.body, /retrieved|sha256:/u);
});

test("review publishes typed overview, navigation coverage, agent identity, and quarantine reasons", () => {
  const summary = "Один дефект требует исправления.";
  const suppressed = {
    ...testFinding(
      "suppressed",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      [],
      "Policy-утверждение не подтверждено инструкцией exact base",
    ),
    category: "policy" as const,
    actionability: "suggested" as const,
  };
  const retained = testFinding(
    "retained",
    { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 43 },
    [],
    "Нужно исправить оставшийся дефект",
  );
  const reviewCase = createTestReviewCase({ summary, risk: "high", findings: [retained] });
  const suppressionSource = createTestReviewCase({
    findings: [retained, suppressed],
    summary,
  }).validatedReview;
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    suppressedFindings: [{ candidate: suppressed, reason: "policy_citation_missing" }],
    suppressionSource,
    presentation: {
      language: "ru",
      visualStyle: "restrained",
      openedDocuments: ["AGENTS.md"],
      openedDocumentBaseUrl: "https://github.example/blob/base",
      changedFileBaseUrl: "https://github.example/blob/head",
      linkedIssue: "#170",
    },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const body = outcome.value.review.body;
  assert.match(body, /### Обзор Pull Request/);
  assert.match(body, /Publish deterministic review behavior/);
  assert.match(body, /Основные изменения/);
  assert.match(body, /Изменения по файлам \(1\)/);
  assert.match(body, /src\/publisher\.ts.*Publishes the reviewed result/s);
  assert.match(body, /Проверено.*exact head.*навигационная карта 1\/1 файлов/);
  assert.match(body, /github\.example\/blob\/head\/src\/publisher\.ts/);
  assert.match(body, /github\.example\/blob\/base\/AGENTS\.md/);
  assert.match(body, /Агент.*codex \(none\).*deterministic-fixture.*-/);
  assert.match(body, /Подавленные замечания \(1\)/);
  assert.match(body, /Policy-утверждение не подтверждено.*карантин/s);
  assert.match(body, /Claim suppressed\. Failure suppressed\. Impact suppressed\./);
  assert.match(body, /Предложение.*Fix suppressed/s);
  assert.ok(body.includes("diff src/publisher\\.ts:42"));
  assert.doesNotMatch(
    outcome.value.review.inlineComments.map(({ body }) => body).join("\n"),
    /Повтор уже признан/,
  );
  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      suppressedFindings: [{ candidate: suppressed, reason: "policy_citation_missing" }],
      presentation,
    }),
    { ok: false, issues: [{ code: "publication_identity_mismatch" }] },
  );
});

test("each policy citation rejection code prints its own quarantine reason", () => {
  const findingFor = (tag: string) => ({
    ...testFinding(
      tag,
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      [],
      `Suppressed ${tag}`,
    ),
    category: "policy" as const,
    actionability: "suggested" as const,
  });
  const retained = testFinding(
    "retained",
    { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 41 },
    [],
    "A real defect stays published",
  );
  const notVerbatim = findingFor("not-verbatim");
  const pathMismatch = findingFor("path-mismatch");
  const reviewCase = createTestReviewCase({ findings: [retained] });
  const suppressionSource = createTestReviewCase({
    findings: [retained, notVerbatim, pathMismatch],
  }).validatedReview;
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    suppressedFindings: [
      { candidate: notVerbatim, reason: "policy_citation_not_verbatim" },
      { candidate: pathMismatch, reason: "policy_citation_path_mismatch" },
    ],
    suppressionSource,
    presentation,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const body = outcome.value.review.body;
  assert.match(body, /does not match the instruction text verbatim/);
  assert.match(body, /does not match a known instruction path/);
});

test("verified and unverified diff findings publish inline while invalid anchors stay rejected", () => {
  const evidence = [
    testEvidence("evidence-diff"),
    testEvidence("evidence-file"),
    testEvidence("evidence-pr"),
    testEvidence("evidence-repository"),
    testEvidence("evidence-unverified"),
    testEvidence("evidence-rejected"),
  ];
  const findings = [
    testFinding(
      "diff",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      [testEvidence("evidence-diff")],
      "Verified diff",
    ),
    testFinding(
      "file",
      { type: "file", path: "src/recovery.ts", line: 10 },
      [testEvidence("evidence-file")],
      "Verified file",
    ),
    testFinding(
      "pr",
      { type: "pull_request", field: "body" },
      [testEvidence("evidence-pr")],
      "Verified pull request",
    ),
    testFinding(
      "repository",
      { type: "repository", rule: "protect <main>" },
      [testEvidence("evidence-repository")],
      "Verified repository </details>\n## injected @org/security \u202espoof",
    ),
    testFinding(
      "unverified",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 43 },
      [testEvidence("evidence-unverified")],
      "Unverified candidate",
    ),
    testFinding(
      "rejected",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 999 },
      [testEvidence("evidence-rejected")],
      "Rejected candidate",
    ),
  ];
  const reviewCase = createTestReviewCase({
    evidence,
    findings,
    invalidFindingIds: ["rejected"],
    observedEvidenceIds: ["evidence-diff", "evidence-file", "evidence-pr", "evidence-repository"],
  });
  const outcome = plan(reviewCase);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(
    outcome.value.review.inlineComments.map(({ findingLocalId, path, side, line }) => ({
      findingLocalId,
      path,
      side,
      line,
    })),
    [
      { findingLocalId: "f-1", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      { findingLocalId: "f-2", path: "src/publisher.ts", side: "RIGHT", line: 43 },
    ],
  );
  for (const title of ["Verified file", "Verified pull request"]) {
    assert.match(outcome.value.review.body, new RegExp(title));
  }
  const inlineBodies = outcome.value.review.inlineComments.map(({ body }) => body).join("\n");
  assert.match(inlineBodies, /Verified diff/);
  assert.match(outcome.value.review.body, /Verified repository/);
  assert.match(inlineBodies, /Unverified candidate/);
  assert.match(outcome.value.review.body, /Suppressed comments[\s\S]*Rejected candidate/);
  assert.doesNotMatch(outcome.value.review.body, /\n## injected/);
  assert.doesNotMatch(outcome.value.review.body, /@org\/security/);
  assert.match(outcome.value.review.body, /@\u200borg\/security/);
  assert.doesNotMatch(outcome.value.review.body, /\u202e/);
  assert.match(outcome.value.review.body, /repository rule protect/);
  assert.match(outcome.value.review.inlineComments[1]?.body ?? "", /not independently verified/i);
});

test("review publishes every diff candidate inline regardless of severity", () => {
  const candidates = [
    { id: "medium", severity: "medium" as const, confidence: 1, line: 40 },
    { id: "high-a", severity: "high" as const, confidence: 0.99, line: 43 },
    { id: "critical", severity: "critical" as const, confidence: 0.97, line: 44 },
    { id: "high-b", severity: "high" as const, confidence: 0.98, line: 41 },
  ].map(({ id, severity, confidence, line }) => ({
    ...testFinding(
      id,
      { type: "diff" as const, path: "src/publisher.ts", side: "RIGHT" as const, line },
      [],
      `Title ${id}`,
    ),
    severity,
    confidence,
  }));
  const reviewCase = createTestReviewCase({ findings: candidates });
  const presentation = {
    language: "ru" as const,
    visualStyle: "expressive" as const,
    openedDocuments: ["AGENTS.md"],
    linkedIssue: "#3",
    sections: { status: true, context: true, delta: true },
  };
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.verdict, "CHANGES_REQUIRED");
  assert.equal(outcome.value.review.event, "COMMENT");
  assert.equal(outcome.value.checkRun.conclusion, "action_required");
  assert.deepEqual(
    outcome.value.review.inlineComments.map(({ findingLocalId }) => findingLocalId),
    ["f-4", "f-2", "f-3", "f-1"],
  );
  assert.match(outcome.value.review.body, /^## ⛔ Нужны изменения/mu);
  assert.match(
    outcome.value.review.body,
    /Проверено.*4 inline.*0 без diff-anchor.*0 дополнительных/,
  );
  assert.doesNotMatch(outcome.value.review.body, /Уверенность модели/);
  assert.match(outcome.value.review.inlineComments[0]?.body ?? "", /Title medium/);
  assert.match(outcome.value.review.inlineComments[3]?.body ?? "", /Title critical/);
  assert.doesNotMatch(
    outcome.value.review.body,
    /Title medium|Title critical|tool:provider|evidence:/i,
  );
  assert.doesNotMatch(
    outcome.value.review.inlineComments[3]?.body ?? "",
    /tool:provider|evidence:|Основания:/i,
  );
  assert.match(
    outcome.value.review.inlineComments[3]?.body ?? "",
    /Кандидат модели, независимо не проверен/i,
  );
  assert.match(outcome.value.checkRun.summary, /Candidates: 4 total, 4 published, 4 inline/);

  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: {
        ...presentation,
        template: "{{verdict}} {{observations}} {{grom_marker}}",
      },
    }),
    { ok: false, issues: [{ code: "publication_input_invalid" }] },
  );
});

test("a long Russian finding is published verbatim and in full", () => {
  const body =
    "Эффект нормализует draft относительно нового stored только при наличии saved. Если обычный успешный refetch приносит порядок, совпадающий с текущим draft, интерфейс становится чистым, но сам draft остаётся и продолжает иметь приоритет над последующими серверными версиями. Оператор переставляет A в D, но ещё не сохраняет. Другой администратор сохраняет такой же D, и повторный запрос контекста — например, после восстановления сети — получает D. dirty становится false, однако строка 92 завершает эффект из-за saved === null и draft не очищается. Когда затем другой администратор сохраняет C и следующий refetch получает C, экран продолжает показывать D и снова объявляет его несохранённым изменением. Оператор не видит актуальную конфигурацию тенанта и может нажать сохранение, отправив полный устаревший D и молча перезаписав более новый порядок C другого администратора.";
  const suggestion =
    "Нормализовать draft относительно stored при каждой новой успешной версии контекста независимо от saved: если текущий draft совпал с пришедшим stored, сбросить его в null; несовпадающий пользовательский черновик сохранить. Логику временного щита saved оставить отдельной.";
  const evidence = testEvidence("long-finding-evidence");
  const base = {
    ...testFinding(
      "long-inline-finding",
      {
        type: "diff" as const,
        path: "apps/web-user/src/app/dashboard/admin/dashboard-layout/page.tsx",
        side: "RIGHT" as const,
        line: 92,
      },
      [evidence],
      "«Чистый» draft переживает обычный refetch и скрывает следующий серверный порядок",
    ),
    body,
    suggestion,
  };
  const nonDiff = {
    ...base,
    title: `${base.title} (file)`,
    location: {
      type: "file" as const,
      path: "src/recovery.ts",
      line: 92,
    },
  };
  const reviewCase = createTestReviewCase({
    evidence: [evidence],
    findings: [base, nonDiff],
    observedEvidenceIds: [evidence.source],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      language: "ru",
      visualStyle: "expressive",
      openedDocuments: [],
      linkedIssue: null,
    },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments[0]?.body.includes(body), true);
  assert.equal(outcome.value.review.inlineComments[0]?.body.includes(suggestion), true);
  assert.equal(outcome.value.review.body.includes(body), true);
  assert.equal(outcome.value.review.body.includes(suggestion), true);
  assert.doesNotMatch(
    `${outcome.value.review.body}\n${outcome.value.review.inlineComments[0]?.body ?? ""}`,
    /…|Сценарий отказа/u,
  );
});

test("different defect types keep their own prose instead of one forced template", () => {
  const cases = [
    ["concurrency", "Два завершения меняют один lease в обратном порядке."],
    ["data", "Новый баланс расходится с уже подтверждённым ledger."],
    ["api", "Ответ 200 нарушает опубликованный nullable-контракт."],
    ["ui", "Экран показывает сохранённое состояние для чужой версии."],
    ["performance", "Повторный обход квадратично замедляет пакет из тысяч строк."],
    ["security", "Проверка роли происходит после раскрытия tenant-данных."],
    ["acceptance", "Один обязательный критерий спецификации вообще не реализован."],
  ] as const;
  const findings = cases.map(([id, body], index) => ({
    ...testFinding(
      id,
      {
        type: "diff" as const,
        path: "src/example.ts",
        side: "RIGHT" as const,
        line: index + 1,
      },
      [],
      id,
    ),
    body,
  }));
  const outcome = plan(createTestReviewCase({ findings }));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments.length, 7);
  for (const [, body] of cases) {
    assert.equal(
      outcome.value.review.inlineComments.some((comment) => comment.body.includes(body)),
      true,
    );
  }
  assert.doesNotMatch(
    outcome.value.review.inlineComments.map(({ body }) => body).join("\n"),
    /Сценарий отказа/u,
  );
});

test("informational findings keep a NO_BLOCKERS Review successful regardless of severity", () => {
  const candidate = {
    ...testFinding(
      "advisory",
      { type: "diff" as const, path: "src/publisher.ts", side: "RIGHT" as const, line: 42 },
      [],
      "Advisory candidate",
    ),
    severity: "critical" as const,
    actionability: "informational" as const,
  };
  const reviewCase = createTestReviewCase({ findings: [candidate] });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      language: "ru",
      visualStyle: "expressive",
      openedDocuments: ["AGENTS.md"],
      linkedIssue: null,
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.verdict, "NO_BLOCKERS");
  assert.equal(outcome.value.review.event, "COMMENT");
  assert.equal(outcome.value.checkRun.conclusion, "success");
  assert.equal(outcome.value.review.inlineComments.length, 1);
  assert.match(outcome.value.review.inlineComments[0]?.body ?? "", /Сведения/u);
});

test("mandatory non-diff findings stay concise and never expose internal evidence ids", () => {
  const evidence = [testEvidence("evidence-a"), testEvidence("evidence-b")];
  const reviewCase = createTestReviewCase({
    evidence,
    findings: [
      testFinding("a", { type: "file", path: "src/recovery.ts", line: 10 }, [
        testEvidence("evidence-a"),
      ]),
      testFinding("b", { type: "pull_request", field: "body" }, [testEvidence("evidence-b")]),
    ],
    observedEvidenceIds: ["evidence-a", "evidence-b"],
  });
  const presentation = {
    language: "en" as const,
    visualStyle: "restrained" as const,
    openedDocuments: ["AGENTS.md"],
    linkedIssue: "#7",
  };
  const rendered = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation,
  });
  assert.equal(rendered.ok, true);
  if (rendered.ok) {
    assert.match(rendered.value.review.body, /src\/recovery\.ts:10/);
    assert.match(rendered.value.review.body, /pull request body/);
    assert.doesNotMatch(
      rendered.value.review.body,
      /evidence-a|evidence-b|tool:provider|evidence:/i,
    );
  }
  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation,
    }),
    rendered,
  );
  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: {
        ...presentation,
        template: "{{verdict}} {{grom_marker}}",
      },
    }),
    { ok: false, issues: [{ code: "publication_input_invalid" }] },
  );
});

test("renderer is order-independent and fails closed on identity", () => {
  const evidence = [testEvidence("evidence-a"), testEvidence("evidence-b")];
  const findings = [
    testFinding("b", { type: "file", path: "src/recovery.ts", line: 20 }, [
      testEvidence("evidence-b"),
    ]),
    testFinding("a", { type: "diff", path: "src/publisher.ts", side: "LEFT", line: 12 }, [
      testEvidence("evidence-a"),
    ]),
  ];
  const first = createTestReviewCase({ evidence, findings });
  const second = createTestReviewCase({
    evidence: [...evidence].reverse(),
    findings: [...findings].reverse(),
  });
  const firstPlan = plan(first);
  const secondPlan = plan(second);
  assert.equal(firstPlan.ok, true);
  assert.equal(secondPlan.ok, true);
  if (firstPlan.ok && secondPlan.ok) assert.deepEqual(firstPlan.value, secondPlan.value);

  const different = createTestReviewCase();
  const spliced = createReviewPublicationPlan({
    validatedReview: different.validatedReview,
    decision: first.decision,
    policy: first.policy,
    presentation,
  });
  assert.deepEqual(spliced, {
    ok: false,
    issues: [{ code: "publication_input_invalid" }],
  });

  const anchorEvidence = testEvidence("evidence-anchor");
  const anchorFinding = testFinding(
    "anchor",
    { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
    [anchorEvidence],
  );
  const validAnchor = createTestReviewCase({
    evidence: [anchorEvidence],
    findings: [anchorFinding],
  });
  const rejectedAnchor = createTestReviewCase({
    evidence: [anchorEvidence],
    findings: [anchorFinding],
    invalidFindingIds: ["anchor"],
  });
  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: rejectedAnchor.validatedReview,
      decision: validAnchor.decision,
      policy: validAnchor.policy,
      presentation,
    }),
    { ok: false, issues: [{ code: "publication_input_invalid" }] },
  );
});

test("renderer keeps more than one hundred independent inline findings", () => {
  const findings = Array.from({ length: 101 }, (_, index) =>
    testFinding(
      `uncapped-${String(index)}`,
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      [],
      `Finding ${String(index)}`,
    ),
  );
  const outcome = plan(createTestReviewCase({ findings }));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments.length, 101);
});

test("an informational policy candidate stays visible inline", () => {
  const item = testEvidence("evidence-policy");
  const reviewCase = createTestReviewCase({
    runId: "run-policy-observation",
    evidence: [item],
    observedEvidenceIds: [],
    findings: [
      {
        ...testFinding(
          "policy",
          { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
          [item],
          "Committed test rewritten",
        ),
        category: "policy",
        severity: "medium",
        actionability: "informational",
      },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments.length, 1);
  assert.match(outcome.value.review.inlineComments[0]?.body ?? "", /Information/u);
});

test("reviewer-note telemetry trusts coordinator ids without changing Review verdict", () => {
  const reviewCase = createTestReviewCase({
    runId: "run-obligation-counter",
    obligationIds: ["obligation-10", "obligation-11"],
    checks: [
      { obligation_id: "obligation-10", name: "note", status: "passed" },
      { obligation_id: "obligation-unknown", name: "note", status: "passed" },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      language: "ru",
      visualStyle: "expressive",
      openedDocuments: ["AGENTS.md"],
      linkedIssue: "#666",
      linkedIssueSource: "mentioned",
      obligationIds: ["obligation-10", "obligation-11"],
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.match(outcome.value.review.body, /Замечания ревьюера:\*\* 2, закрыто 1/);
  assert.match(outcome.value.review.body, /Спека:\*\* #666 \(упомянута\)/);
  assert.equal(outcome.value.verdict, "CLEAN");
});

test("a review without obligations prints no reviewer-note line", () => {
  const reviewCase = createTestReviewCase({ runId: "run-no-obligation" });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      language: "ru",
      visualStyle: "expressive",
      openedDocuments: [],
      linkedIssue: null,
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.doesNotMatch(outcome.value.review.body, /Замечания ревьюера/);
  assert.match(outcome.value.review.body, /Спека:\*\* нет/);
});

// The Agent line is an audit record. It shows the effort recorded by the coordinator that completed
// inference.
test("the agent line carries the effort the coordinator measured", () => {
  const outcome = planWithEffort(caseFor("NO_BLOCKERS"), "xhigh");
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.match(outcome.value.review.body, /Agent.*codex \(none\).*deterministic-fixture.*xhigh/);
});

test("the agent line prefers the coordinator effort over the one the model named", () => {
  const reviewCase = createTestReviewCase({
    runId: "run-effort-precedence",
    modelEffort: "medium",
  });
  const outcome = planWithEffort(reviewCase, "xhigh");
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.match(outcome.value.review.body, /Agent.*deterministic-fixture.*xhigh/);
  assert.doesNotMatch(outcome.value.review.body, /Agent.*medium/);
});

const priorFinding: PriorSubjectFinding = {
  fingerprint: testDigest("d"),
  category: "correctness",
  title: "Прошлая находка",
  location: { type: "file" as const, path: "src/recovery.ts", line: 14 },
  claim: "Claim prior. Quota is not reset.",
  remoteCommentId: "9001",
  priorRunId: "run-review-41",
  priorHeadSha: "e".repeat(40),
};

function deltaSection(body: string): string {
  const start = body.indexOf("### Что изменилось с прошлого прогона");
  assert.notEqual(start, -1, "секция дельты отсутствует");
  const end = body.indexOf("**Проверено:**", start);
  return body.slice(start, end === -1 ? undefined : end);
}

function deltaPresentation(
  changedPathsSincePriorHead: ReadonlySet<string> | null,
  findings: readonly (typeof priorFinding)[] = [priorFinding],
  seenPoints: readonly PriorSubjectPoint[] = [],
) {
  return {
    language: "ru" as const,
    visualStyle: "expressive" as const,
    openedDocuments: ["AGENTS.md"],
    linkedIssue: "#510",
    sections: { status: true, context: true, delta: true },
    priorSubject: {
      installationId: "10001",
      repositoryId: "20002",
      subjectNumber: 42,
      subjectUrl: "https://github.com/acme/service/pull/42",
      findings,
      seenPoints,
      changedPathsSincePriorHead,
    },
  };
}

test("a prior finding status the coordinator never supplied is refused, not printed", () => {
  const reviewCase = createTestReviewCase({
    priorFindingStatuses: [{ fingerprint: testDigest("f"), status: "still_open" }],
  });

  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: deltaPresentation(new Set()),
    }),
    { ok: false, issues: [{ code: "publication_input_invalid" }] },
  );
});

test("a fixed prior finding without evidence is refused, not published as closed", () => {
  const reviewCase = createTestReviewCase({
    priorFindingStatuses: [{ fingerprint: priorFinding.fingerprint, status: "fixed" }],
  });

  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: deltaPresentation(new Set()),
    }),
    { ok: false, issues: [{ code: "publication_input_invalid" }] },
  );
});

test("silence about a prior finding is published as not examined, never as fixed", () => {
  const reviewCase = createTestReviewCase({});
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set()),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(
    section,
    /<summary>Закрыто с прошлого прогона \(1\)<\/summary>\n\n- .*Прошлая находка.*не проверялось в этом прогоне/,
  );
  assert.match(section, /#discussion_r9001/);
  assert.match(section, /\*\*Открыто:\*\*\n- нет/);
});

test("a still-open prior finding is published only under the open findings heading", () => {
  const reviewCase = createTestReviewCase({
    priorFindingStatuses: [{ fingerprint: priorFinding.fingerprint, status: "still_open" }],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set()),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Прошлая находка/);
  assert.match(section, /Закрыто 0 ·/);
});

test("a new finding on an untouched point is admitted as previously missed", () => {
  const item = testEvidence("evidence-missed");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      testFinding(
        "missed",
        { type: "file", path: "src/recovery.ts", line: 90 },
        [item],
        "Давний недосмотр",
      ),
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(["src/publisher.ts"])),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Не замечено раньше:\*\*\n- .*Давний недосмотр/);
  assert.match(section, /\*\*Открыто:\*\*\n- нет/);
});

test("a new finding on a changed point stays open instead of claiming a missed recall", () => {
  const item = testEvidence("evidence-fresh");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      testFinding(
        "fresh",
        { type: "file", path: "src/recovery.ts", line: 90 },
        [item],
        "Новый дефект",
      ),
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(["src/recovery.ts"])),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Новый дефект.*новая/);
  assert.match(section, /\*\*Не замечено раньше:\*\*\n- нет/);
});

test("an unreachable prior head empties previously missed instead of guessing", () => {
  const item = testEvidence("evidence-unknown");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      testFinding(
        "unknown",
        { type: "file", path: "src/recovery.ts", line: 90 },
        [item],
        "Догадка",
      ),
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(null),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Не замечено раньше:\*\*\n- нет/);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Догадка.*новая/);
});

test("the first run of a subject prints no delta section", () => {
  const reviewCase = createTestReviewCase({});
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      language: "ru" as const,
      visualStyle: "expressive" as const,
      openedDocuments: ["AGENTS.md"],
      linkedIssue: "#510",
      sections: { status: true, context: true, delta: true },
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.doesNotMatch(outcome.value.review.body, /Что изменилось с прошлого прогона/);
});

test("rephrasing a prior finding does not count as acknowledging a miss", () => {
  const item = testEvidence("evidence-reworded");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      testFinding(
        "reworded",
        { type: "file", path: "src/recovery.ts", line: 14 },
        [item],
        "Та же точка, другие слова",
      ),
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(["src/publisher.ts"]), [
      {
        ...priorFinding,
        category: "reliability",
        claim: "Тот же дефект, названный прошлым прогоном совсем иначе.",
      },
    ]),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Не замечено раньше:\*\*\n- нет/);
  assert.doesNotMatch(section, /Та же точка, другие слова/u);
});

test("publication rejects a withdrawal without a reason", () => {
  const reviewCase = createTestReviewCase({
    priorFindingStatuses: [{ fingerprint: testDigest("d"), status: "withdrawn" }],
  });

  assert.deepEqual(
    createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: deltaPresentation(new Set()),
    }),
    { ok: false, issues: [{ code: "publication_input_invalid" }] },
  );
});

test("republishing a finding keeps it open regardless of the status the pass claimed", () => {
  const item = testEvidence("evidence-republished");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      {
        ...testFinding(
          "republished",
          { type: "file", path: "src/recovery.ts", line: 14 },
          [item],
          "Тот же дефект этого прогона",
        ),
        category: "correctness" as const,
      },
    ],
    priorFindingStatuses: [
      { fingerprint: priorFinding.fingerprint, status: "fixed", evidence: [item] },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(["src/recovery.ts"])),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Прошлая находка/);
  assert.match(section, /Закрыто 0 ·/);
});

test("only a thread for a finding proven closed is queued for resolution", () => {
  const item = testEvidence("evidence-resolve");
  const withoutComment = {
    ...priorFinding,
    fingerprint: testDigest("c"),
    location: { type: "file" as const, path: "src/other.ts", line: 3 },
    remoteCommentId: null,
  };
  const stillOpen = {
    ...priorFinding,
    fingerprint: testDigest("b"),
    location: { type: "file" as const, path: "src/quota.ts", line: 8 },
    remoteCommentId: "9002",
  };
  const silent = {
    ...priorFinding,
    fingerprint: testDigest("a"),
    location: { type: "file" as const, path: "src/silent.ts", line: 5 },
    remoteCommentId: "9003",
  };
  const reviewCase = createTestReviewCase({
    evidence: [item],
    priorFindingStatuses: [
      { fingerprint: priorFinding.fingerprint, status: "fixed", evidence: [item] },
      { fingerprint: withoutComment.fingerprint, status: "fixed", evidence: [item] },
      { fingerprint: stillOpen.fingerprint, status: "still_open" },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(), [priorFinding, withoutComment, stillOpen, silent]),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.closedPriorCommentIds, ["9001"]);
});

// A repeat review must avoid opening new threads for defects whose original threads remain open.
test("a prior thread whose area this review threads again is closed as superseded", () => {
  const item = testEvidence("evidence-superseded");
  const prior = {
    ...priorFinding,
    category: "reliability" as const,
    location: { type: "diff" as const, path: "src/publisher.ts", side: "RIGHT" as const, line: 12 },
  };
  const outcomeFor = (location: ReviewFindingV5["location"]) => {
    const reviewCase = createTestReviewCase({
      evidence: [item],
      priorFindingStatuses: [{ fingerprint: prior.fingerprint, status: "still_open" }],
      findings: [testFinding("again", location, [item], "Тот же дефект")],
    });
    return createReviewPublicationPlan({
      validatedReview: reviewCase.validatedReview,
      decision: reviewCase.decision,
      policy: reviewCase.policy,
      presentation: deltaPresentation(new Set(), [prior]),
    });
  };

  const threadedAgain = outcomeFor({
    type: "diff",
    path: "src/publisher.ts",
    side: "RIGHT",
    line: 40,
  });
  assert.equal(threadedAgain.ok, true);
  if (!threadedAgain.ok) return;
  assert.equal(threadedAgain.value.review.inlineComments.length, 1);
  assert.deepEqual(threadedAgain.closedPriorCommentIds, ["9001"]);

  const printedInBody = outcomeFor({ type: "file", path: "src/publisher.ts", line: 40 });
  assert.equal(printedInBody.ok, true);
  if (!printedInBody.ok) return;
  assert.equal(printedInBody.value.review.inlineComments.length, 0);
  assert.deepEqual(printedInBody.closedPriorCommentIds, []);
});

test("an unrelated finding in the same file and category leaves a proven fix intact", () => {
  const item = testEvidence("evidence-other-point");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      {
        ...testFinding(
          "other-point",
          { type: "file", path: "src/recovery.ts", line: 91 },
          [item],
          "Другой дефект того же файла",
        ),
        category: "correctness" as const,
      },
    ],
    priorFindingStatuses: [
      { fingerprint: priorFinding.fingerprint, status: "fixed", evidence: [item] },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(["src/recovery.ts"])),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(
    section,
    /<summary>Закрыто с прошлого прогона \(1\)<\/summary>\n\n- .*Прошлая находка.*исправлено/,
  );
  // A previously mentioned area is ineligible for a new-finding label. Once the old finding is
  // closed, only the current open finding belongs in the section.
  assert.match(section, /\*\*Открыто:\*\*\n- .*Другой дефект того же файла/);
  assert.doesNotMatch(section, /Другой дефект того же файла.*новая/u);
});

test("a finding shown in a previous quarantine is already known in the next review", () => {
  const item = testEvidence("evidence-prior-quarantine");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      testFinding(
        "prior-quarantine",
        { type: "file", path: "src/recovery.ts", line: 90 },
        [item],
        "Дефект в области прошлого карантина",
      ),
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(
      new Set(["src/publisher.ts"]),
      [priorFinding],
      [{ category: "reliability", location: { type: "file", path: "src/recovery.ts", line: 5 } }],
    ),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Не замечено раньше:\*\*\n- нет/);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Дефект в области прошлого карантина/);
  assert.doesNotMatch(section, /Дефект в области прошлого карантина.*новая/u);
});

test("a shifted line anchor neither duplicates the finding nor counts as a missed finding", () => {
  const item = testEvidence("evidence-shifted");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      {
        ...testFinding(
          "shifted",
          { type: "file", path: "src/recovery.ts", line: 91 },
          [item],
          "Тот же файл, другая строка",
        ),
        category: "correctness" as const,
      },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set()),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Не замечено раньше:\*\*\n- нет/);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Прошлая находка/);
  assert.doesNotMatch(section, /Тот же файл, другая строка/u);
  assert.match(section, /Закрыто 0 ·/);
});

test("an inline finding repeated verbatim keeps the previous record open", () => {
  const item = testEvidence("evidence-repeated");
  const repeated = {
    ...testFinding(
      "repeated",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      [item],
      "Повторённая находка",
    ),
    category: "correctness" as const,
  };
  const reviewCase = createTestReviewCase({ evidence: [item], findings: [repeated] });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      ...deltaPresentation(new Set(), [
        {
          ...priorFinding,
          location: { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
        },
      ]),
      reconsideration: {
        sourceReviewUrl: "https://github.com/acme/service/pull/42#pullrequestreview-1",
        mode: "discussion" as const,
        priorFindings: [repeated],
      },
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments.length, 0);
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Прошлая находка/);
  assert.match(section, /Закрыто 0 ·/);
});

test("a new thread in the same area leaves the thread for a verbatim finding open", () => {
  const item = testEvidence("evidence-repeated-neighbour");
  const repeated = {
    ...testFinding(
      "repeated",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      [item],
      "Повторённая находка",
    ),
    category: "correctness" as const,
  };
  const neighbour = {
    ...testFinding(
      "neighbour",
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 50 },
      [item],
      "Соседний дефект",
    ),
    category: "correctness" as const,
  };
  const reviewCase = createTestReviewCase({ evidence: [item], findings: [repeated, neighbour] });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      ...deltaPresentation(new Set(), [
        {
          ...priorFinding,
          location: { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
        },
      ]),
      reconsideration: {
        sourceReviewUrl: "https://github.com/acme/service/pull/42#pullrequestreview-1",
        mode: "discussion" as const,
        priorFindings: [repeated],
      },
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments.length, 1);
  assert.deepEqual(outcome.closedPriorCommentIds, []);
});

test("a quarantined finding is omitted from the open findings section", () => {
  const item = testEvidence("evidence-quarantined-fixed");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      {
        ...testFinding(
          "quarantined",
          { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 999 },
          [item],
          "Карантинная находка",
        ),
        category: "correctness" as const,
      },
    ],
    invalidFindingIds: ["quarantined"],
    priorFindingStatuses: [
      { fingerprint: priorFinding.fingerprint, status: "fixed", evidence: [item] },
    ],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(), [
      { ...priorFinding, location: { type: "file", path: "src/publisher.ts", line: 7 } },
    ]),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const body = outcome.value.review.body;
  const section = deltaSection(body);
  assert.match(
    section,
    /<summary>Закрыто с прошлого прогона \(1\)<\/summary>\n\n- .*Прошлая находка.*исправлено/,
  );
  // The reader can see the quarantined finding below. The open findings section excludes it because
  // the coordinator did not accept the claim.
  assert.match(section, /\*\*Открыто:\*\*\n- нет/);
  assert.match(body, /Карантинная находка/);
});

test("a quarantined finding still keeps the previous record open", () => {
  const item = testEvidence("evidence-quarantined");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    findings: [
      {
        ...testFinding(
          "quarantined",
          { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 999 },
          [item],
          "Карантинная находка",
        ),
        category: "correctness" as const,
      },
    ],
    invalidFindingIds: ["quarantined"],
  });
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: deltaPresentation(new Set(), [
      {
        ...priorFinding,
        location: { type: "file", path: "src/publisher.ts", line: 7 },
      },
    ]),
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.review.inlineComments.length, 0);
  const section = deltaSection(outcome.value.review.body);
  assert.match(section, /\*\*Открыто:\*\*\n- .*Прошлая находка/);
  assert.match(section, /Закрыто 0 ·/);
});

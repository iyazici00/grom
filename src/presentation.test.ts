import assert from "node:assert/strict";
import test from "node:test";
import { renderReviewPresentation, renderWebSourcesSpoiler } from "./presentation.js";

const base = {
  verdict: "NO_BLOCKERS" as const,
  overview: {
    purpose: "Публикует результат Review.",
    changes: ["Добавляет общий model-owned вывод."],
    files: [{ path: "src/publisher.ts", role: "Публикует результат." }],
  },
  candidateCounts: { total: 4, displayed: 3 },
  covered: "full diff, 12 files",
  read: ["AGENTS.md", "docs/CONSTITUTION.md"],
  spec: "#42",
  observations: ["Canonical rerun is preserved."],
  language: "ru" as const,
  visualStyle: "restrained" as const,
  degraded: false,
  marker: "<!-- grom:review:v1 run-1 -->",
};

test("templates fail closed on invalid placeholders and keep every observation", () => {
  assert.throws(() =>
    renderReviewPresentation({ ...base, template: "{{verdict}} {{unknown}} {{grom_marker}}" }),
  );
  assert.throws(() => renderReviewPresentation({ ...base, template: "{{verdict}}" }));
  const body = renderReviewPresentation({ ...base, observations: ["a", "b", "c", "d"] });
  for (const observation of ["a", "b", "c", "d"]) assert.match(body, new RegExp(observation));
});

test("the semantic conclusion stays visible in every visual style", () => {
  for (const visualStyle of ["plain", "restrained", "expressive"] as const) {
    assert.match(renderReviewPresentation({ ...base, visualStyle }), /^## ✅ Блокеров нет$/mu);
  }
});

test("review leads with an expressive verdict and puts secondary context under details", () => {
  const body = renderReviewPresentation({
    ...base,
    verdict: "CHANGES_SUGGESTED",
    visualStyle: "expressive",
    summary: "Два изменения требуют внимания до merge.",
    candidateCounts: { total: 6, displayed: 6, inline: 3, nonInline: 1, informational: 2 },
    primaryObservations: ["HIGH / reliability: проблема без diff anchor"],
    observations: ["LOW / maintainability: дополнительный совет"],
  });

  assert.match(body, /^## 💬 Есть замечания/mu);
  assert.match(body, /Проверено.*full diff, 12 files.*3 inline.*1 без diff-anchor/);
  assert.match(body, /<summary>Изменения по файлам \(1\)<\/summary>/);
  assert.match(body, /<summary>Дополнительные замечания \(1\)<\/summary>/);
  assert.match(body, /<summary>Основания Review<\/summary>[\s\S]*Два изменения требуют внимания/);
  const fileMap = body.indexOf("<details>\n<summary>Изменения по файлам");
  assert.ok(body.indexOf("проблема без diff anchor") < fileMap);
  assert.ok(body.indexOf("дополнительный совет") > fileMap);
  assert.ok(body.indexOf("**Спека:** #42") < fileMap);
});

test("optional sections can hide context but never model-owned findings", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    primaryObservations: ["Mandatory finding"],
    observations: ["Optional advisory"],
    sections: { status: false, context: false, delta: false },
  });

  assert.match(body, /Mandatory finding/);
  assert.match(body, /Optional advisory|<details>/);
  assert.doesNotMatch(body, /AGENTS\.md|Уверенность модели/);
  assert.match(body, /\*\*Спека:\*\* #42/);
  assert.match(body, /grom:review:v1/);
});

test("review states a missing specification instead of hiding the absence", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    spec: null,
    sections: { status: false, context: false, delta: false },
  });

  assert.match(body, /\*\*Спека:\*\* нет/);
  assert.match(body, /Изменения по файлам/);
});

test("review renders all five typed conclusions in Russian and English", () => {
  const rendered = {
    ...base,
    summary: "Review result.",
    observations: [],
  };
  const cases = [
    ["CLEAN", "✅ Всё хорошо", "✅ Everything looks good"],
    ["NO_BLOCKERS", "✅ Блокеров нет", "✅ No blockers"],
    ["CHANGES_SUGGESTED", "💬 Есть замечания", "💬 Suggestions"],
    ["CHANGES_REQUIRED", "⛔ Нужны изменения", "⛔ Changes required"],
    ["INSUFFICIENT_EVIDENCE", "⚠️ Недостаточно данных", "⚠️ Insufficient evidence"],
  ] as const;
  for (const [verdict, russian, english] of cases) {
    assert.match(
      renderReviewPresentation({ ...rendered, verdict }),
      new RegExp(`^## ${russian}$`, "mu"),
    );
    assert.match(
      renderReviewPresentation({ ...rendered, verdict, language: "en" }),
      new RegExp(`^## ${english}$`, "mu"),
    );
  }
});

test("review marks a mentioned specification as mentioned rather than formal", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    spec: "#666",
    specSource: "mentioned",
  });

  assert.match(body, /\*\*Спека:\*\* #666 \(упомянута\)/);
});

test("review names several mentioned specifications instead of choosing one", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    spec: "#666, #667",
    specSource: "mentioned",
  });

  assert.match(body, /\*\*Спека:\*\* #666, #667 \(упомянуты\)/);
});

test("a long list of opened documents links each file and does not consume the overview budget", () => {
  const read = Array.from({ length: 90 }, (_, index) => `src/module-${String(index)}/index.ts`);
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    read,
    readBaseUrl: "https://github.com/maintainer/grom/blob/abc123",
  });

  assert.match(
    body,
    /- \[src\/module-0\/index\.ts\]\(https:\/\/github\.com\/maintainer\/grom\/blob\/abc123\/src\/module-0\/index\.ts\)/,
  );
  assert.equal(body.split("\n").filter((line) => line.startsWith("- [src/module-")).length, 90);
  assert.ok(
    body.trim().split(/\s+/).length > 150,
    "the whole body outgrows the compact budget, so only the disclosure exemption lets it render",
  );
});

test("review stays byte-identical when nothing was dropped", () => {
  const shared = {
    ...base,
    visualStyle: "expressive" as const,
    sections: { status: true, context: true, delta: true },
  };
  assert.equal(
    renderReviewPresentation({
      ...shared,
    }),
    renderReviewPresentation(shared),
  );
});
test("the verdict identifies the agent, model, and effort", () => {
  const body = renderReviewPresentation({
    ...base,
    agent: { provider: "claude (gateway)", model: "claude-opus-5", effort: "high" },
  });

  assert.match(body, /\*\*Агент:\*\* claude \(gateway\) · claude-opus-5 · high/u);
  assert.match(body, /<details>\n<summary>Основания Review<\/summary>[\s\S]*\*\*Агент:\*\*/u);
  assert.ok(body.indexOf("<details>") < body.indexOf("**Агент:**"));
  assert.doesNotMatch(renderReviewPresentation(base), /Агент:/u);
});

test("shared web spoiler renders successful sources and safe failed attempts", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const spoiler = renderWebSourcesSpoiler({
    language: "ru",
    evidenceRefs: ["tool:open-1"],
    toolTrace: [
      {
        ordinal: 1,
        callId: "search-1",
        tool: "web_search",
        argumentsDigest: digest,
        responseDigest: digest,
        success: true,
        observation: {
          evidenceId: "tool:search-1",
          web: { kind: "search", query: "Node [24]" },
        },
      },
      {
        ordinal: 2,
        callId: "open-1",
        tool: "web_open",
        argumentsDigest: digest,
        responseDigest: digest,
        success: true,
        observation: {
          evidenceId: "tool:open-1",
          retrievedAtMs: 42,
          contentDigest: digest,
          web: {
            kind: "open",
            url: "https://nodejs.org/api/",
            finalUrl: "https://nodejs.org/docs/latest-v24.x/api/",
            title: "Node <API> @team",
          },
        },
      },
      {
        ordinal: 3,
        callId: "failed-1",
        tool: "web_open",
        argumentsDigest: digest,
        responseDigest: digest,
        success: false,
      },
      {
        ordinal: 4,
        callId: "failed-search-1",
        tool: "web_search",
        argumentsDigest: digest,
        responseDigest: digest,
        success: false,
        observation: {
          evidenceId: "tool:failed-search-1",
          web: {
            kind: "search",
            query: "Node timeout",
            status: "failed",
          },
        },
      },
      {
        ordinal: 5,
        callId: "web-other",
        tool: "web_unsupported",
        argumentsDigest: digest,
        responseDigest: digest,
        success: false,
      },
    ],
  });
  assert.ok(spoiler);
  assert.match(spoiler, /<summary>Внешние источники<\/summary>/u);
  assert.ok(spoiler.includes("Node \\[24\\]"));
  assert.match(spoiler, /Node &lt;API&gt; @​team/u);
  assert.ok(spoiler.includes("[https://nodejs\\.org/api/](https://nodejs.org/api/)"));
  assert.match(spoiler, /получено \[Node &lt;API&gt; @​team\]/u);
  assert.match(spoiler, /использовано как evidence `tool:open-1`/u);
  assert.doesNotMatch(spoiler, /retrieved|sha256:/u);
  assert.ok(spoiler.includes("web\\_open: вызов отклонён"));
  assert.match(spoiler, /Node timeout.*вызов завершился ошибкой/u);
  // An unrecognized action contributes no line. Assert the total so any extra rendering is caught
  // regardless of its wording.
  const sourceRows = spoiler.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(sourceRows.length, 4);
  const prefixed = renderWebSourcesSpoiler({
    language: "en",
    evidenceRefs: ["tool:call-10"],
    toolTrace: [
      {
        tool: "web_open",
        success: true,
        observation: {
          evidenceId: "tool:call-1",
          retrievedAtMs: 42,
          contentDigest: digest,
          web: {
            kind: "open",
            url: "https://nodejs.org/api/",
            finalUrl: "https://nodejs.org/api/",
            title: "Node API",
          },
        },
      },
    ],
  });
  assert.match(prefixed ?? "", /viewed but not used/u);

  const repeated = renderWebSourcesSpoiler({
    language: "en",
    evidenceRefs: ["https://nodejs.org/docs/latest-v24.x/api/"],
    toolTrace: [
      {
        tool: "web_open",
        success: true,
        observation: {
          evidenceId: "tool:repeated-open",
          web: {
            kind: "open",
            url: "https://nodejs.org/api/",
            finalUrl: "https://nodejs.org/docs/latest-v24.x/api/",
          },
        },
      },
    ],
  });
  assert.match(
    repeated ?? "",
    /used as evidence `https:\/\/nodejs\.org\/docs\/latest-v24\.x\/api\/`/u,
  );
  assert.doesNotMatch(repeated ?? "", /viewed but not used/u);
  assert.equal(renderWebSourcesSpoiler({ language: "en", toolTrace: [] }), undefined);
});

test("multi-pass mode is announced in the review body while single-pass runs omit it", () => {
  assert.doesNotMatch(renderReviewPresentation(base), /Режим/u);
  const dual = renderReviewPresentation({ ...base, passes: 2 });
  assert.match(
    dual,
    /^> \*\*Режим:\*\* многопроходное ревью — находки объединены механически из 2 независимых проходов/mu,
  );
  // A sole surviving pass must still declare multi-pass mode without promising a second pass.
  assert.match(
    renderReviewPresentation({ ...base, passes: 1 }),
    /^> \*\*Режим:\*\* многопроходное ревью — находки объединены механически из одного независимого прохода/mu,
  );
  const templated = renderReviewPresentation({
    ...base,
    passes: 2,
    template: "{{verdict}}\n\n{{grom_marker}}",
  });
  assert.match(templated, /^> \*\*Режим:\*\*/mu);
  assert.match(
    renderReviewPresentation({ ...base, passes: 2, language: "en" }),
    /^> \*\*Mode:\*\* multi-pass review — findings merged mechanically from 2 independent passes/mu,
  );
  // Three passes must report 3 rather than calling itself dual.
  assert.match(
    renderReviewPresentation({ ...base, passes: 3 }),
    /^> \*\*Режим:\*\* многопроходное ревью — находки объединены механически из 3 независимых проходов/mu,
  );
});

// Only the review body shows the iteration number. Inline comments belong to one run, and the
// report note counts passes within that run.
test("every review states which pass over this pull request it is", () => {
  const body = renderReviewPresentation({ ...base, iteration: 3 });
  const note = "> **Прогон:** 3-й по этому PR";
  assert.equal(body.split(note).length - 1, 1);
  assert.ok(body.indexOf(note) < body.indexOf("### Обзор Pull Request"));
  const templated = renderReviewPresentation({
    ...base,
    iteration: 1,
    template: "{{verdict}} {{grom_marker}}",
  });
  assert.match(templated, /^> \*\*Прогон:\*\* 1-й по этому PR$/mu);
  assert.ok(templated.indexOf("Прогон") < templated.indexOf("### Обзор Pull Request"));
  assert.match(
    renderReviewPresentation({ ...base, iteration: 2, language: "en" }),
    /^> \*\*Round:\*\* #2 on this pull request$/mu,
  );
  assert.doesNotMatch(renderReviewPresentation(base), /Прогон/u);
  for (const iteration of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => renderReviewPresentation({ ...base, iteration }),
      /review iteration is invalid/u,
    );
  }
});

const delta = {
  fixed: [
    {
      title: "Гонка при повторной публикации",
      location: "diff src/publisher.ts:42 (RIGHT)",
      commentUrl: "https://github.com/o/r/pull/7#discussion_r1",
    },
  ],
  withdrawn: [
    {
      title: "Лишний индекс",
      location: "file src/storage/index.ts:3",
      reason: "База уже его несёт.",
    },
  ],
  notExamined: [{ title: "Пустой таймаут", location: "file src/http.ts:9" }],
  open: [
    {
      title: "Ошибка глотается",
      location: "diff src/publisher.ts:80 (RIGHT)",
      commentUrl: "https://github.com/o/r/pull/7#discussion_r2",
    },
  ],
  openNew: [{ title: "Новый дефект", location: "diff src/publisher.ts:91 (RIGHT)" }],
  previouslyMissed: [{ title: "Давний недосмотр", location: "file src/quota.ts:14" }],
};

test("the run delta prints three blocks and gives every prior finding one visible fate", () => {
  const body = renderReviewPresentation({ ...base, summary: "Actionable result.", delta });

  assert.match(body, /### Что изменилось с прошлого прогона/);
  assert.match(
    body,
    /<summary>Закрыто с прошлого прогона \(3\)<\/summary>\n\n- [^\n]*Гонка при повторной публикации[^\n]*исправлено/,
  );
  assert.match(body, /Лишний индекс.*снято моделью.*База уже его несёт/);
  assert.match(body, /Пустой таймаут.*не проверялось в этом прогоне/);
  assert.match(body, /\*\*Открыто:\*\*[\s\S]*Ошибка глотается/);
  assert.match(body, /Новый дефект.*новая/);
  assert.match(body, /\*\*Не замечено раньше:\*\*[\s\S]*Давний недосмотр/);
  assert.match(
    body,
    /\[Гонка при повторной публикации\]\(https:\/\/github\.com\/o\/r\/pull\/7#discussion_r1\)/,
  );
  assert.ok(
    body.indexOf("Закрыто 3 · Открыто 2 · Не замечено раньше 1") < body.indexOf("Открыто:"),
  );
  assert.ok(body.indexOf("Открыто:") < body.indexOf("Не замечено раньше:"));
  assert.ok(body.indexOf("Не замечено раньше:") < body.indexOf("<summary>Закрыто с прошлого"));
});

test("a delta title keeps code spans as code and escapes markdown only outside them", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    delta: {
      ...delta,
      open: [
        {
          title: "Сумма ниже `min_target_amount` уходит в [вывод] *сразу*, а `a<b` и `x]` нет",
          location: "diff src/order.ts:7 (RIGHT)",
          commentUrl: "https://github.com/o/r/pull/7#discussion_r3",
        },
        { title: "Непарная ` кавычка и @team", location: "file src/order.ts:9" },
      ],
    },
  });

  assert.ok(
    body.includes(
      "- [Сумма ниже `min_target_amount` уходит в \\[вывод\\] \\*сразу\\*, а `a<b` и `x]` нет](https://github.com/o/r/pull/7#discussion_r3)",
    ),
  );
  assert.ok(body.includes("- Непарная \\` кавычка и @\u200bteam — file src/order.ts:9"));
});

function openPart(body: string): string {
  return body.replace(/<details>[\s\S]*?<\/details>/g, "");
}

function listItemsAfter(body: string, heading: string): number {
  const start = body.indexOf(heading);
  assert.notEqual(start, -1, `${heading} отсутствует`);
  const lines = body.slice(start + heading.length).split("\n");
  const firstItem = lines.findIndex((line) => line.startsWith("- "));
  const rest = lines.slice(firstItem);
  const end = rest.findIndex((line) => !line.startsWith("- "));
  return (end === -1 ? rest : rest.slice(0, end)).length;
}

test("a repeated run keeps only actionable parts open and folds main changes and closed items", () => {
  const body = renderReviewPresentation({
    ...base,
    overview: { ...base.overview, changes: ["Первое изменение.", "Второе изменение."] },
    summary: "Actionable result.",
    passes: 2,
    iteration: 3,
    humanReviewNeeds: [{ area: "Договор с вендором", reason: "Код это не решает." }],
    delta,
  });
  const open = openPart(body);

  for (const hidden of [
    "Основные изменения",
    "Первое изменение",
    "Закрыто с прошлого прогона",
    "Гонка при повторной публикации",
    "Лишний индекс",
    "Пустой таймаут",
  ]) {
    assert.doesNotMatch(open, new RegExp(hidden), hidden);
  }
  for (const visible of [
    "## ✅ Блокеров нет",
    "**Прогон:**",
    "**Режим:**",
    "### Обзор Pull Request",
    "Публикует результат Review.",
    "### Что изменилось с прошлого прогона",
    "Закрыто 3 · Открыто 2 · Не замечено раньше 1",
    "Ошибка глотается",
    "Новый дефект",
    "Давний недосмотр",
    "**Проверено:**",
    "**Спека:**",
    "**Нужно решение человека:**",
  ]) {
    assert.ok(open.includes(visible), visible);
  }
  assert.equal(listItemsAfter(open, "**Открыто:**"), 2);
  assert.equal(listItemsAfter(open, "**Не замечено раньше:**"), 1);
  assert.equal(listItemsAfter(body, "<summary>Закрыто с прошлого прогона (3)</summary>"), 3);
  assert.equal(listItemsAfter(body, "<summary>Основные изменения (2)</summary>"), 2);
  assert.match(body, /<summary>Основные изменения \(2\)<\/summary>\n\n- Первое изменение\./);
});

test("nothing closed prints a zero counter instead of an empty folded block", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    delta: { ...delta, fixed: [], withdrawn: [], notExamined: [] },
  });

  assert.match(body, /Закрыто 0 · Открыто 2 · Не замечено раньше 1/);
  assert.doesNotMatch(body, /Закрыто с прошлого прогона/);
});

test("the first run folds only main changes and prints no delta counters", () => {
  const body = renderReviewPresentation({ ...base, summary: "Actionable result." });

  assert.match(body, /<summary>Основные изменения \(1\)<\/summary>/);
  assert.doesNotMatch(openPart(body), /Основные изменения|Добавляет общий model-owned вывод/);
  assert.doesNotMatch(body, /Закрыто \d/);
});

test("a project template gets the same folded main changes", () => {
  const body = renderReviewPresentation({
    ...base,
    template: "{{verdict}}\n{{grom_marker}}",
    delta,
  });

  assert.doesNotMatch(openPart(body), /Основные изменения|Закрыто с прошлого прогона/);
  assert.match(body, /<summary>Основные изменения \(1\)<\/summary>/);
  assert.match(body, /Закрыто 3 · Открыто 2 · Не замечено раньше 1/);
});

test("english delta counters use the english block names", () => {
  const body = renderReviewPresentation({
    ...base,
    language: "en",
    summary: "Actionable result.",
    delta,
  });

  assert.match(body, /Closed 3 · Open 2 · Previously missed 1/);
  assert.match(body, /<summary>Closed since the previous run \(3\)<\/summary>/);
  assert.match(body, /<summary>Main changes \(1\)<\/summary>/);
});

test("an empty delta block says so instead of disappearing", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    delta: { ...delta, previouslyMissed: [] },
  });

  assert.match(body, /\*\*Не замечено раньше:\*\*\n- нет/);
});

test("the delta section is switched off by its own flag alone", () => {
  const body = renderReviewPresentation({
    ...base,
    summary: "Actionable result.",
    delta,
    sections: { status: true, context: true, delta: false },
  });

  assert.doesNotMatch(body, /Что изменилось с прошлого прогона/);
  assert.match(body, /Изменения по файлам/);
});

test("a review without a delta prints no delta section at all", () => {
  const body = renderReviewPresentation({ ...base, summary: "Actionable result." });

  assert.doesNotMatch(body, /Что изменилось с прошлого прогона|Закрыто с прошлого прогона/);
});

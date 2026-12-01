import type { AdmissionFilter } from "./grom-config.js";

interface AdmissionMetadata {
  readonly title: string;
  readonly headRef: string | null;
  readonly labels: readonly string[];
  readonly authorType: string;
  readonly eventReason: string;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && !Array.isArray(value) && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

export function extractAdmissionMetadata(
  payload: Readonly<Record<string, unknown>>,
  eventReason: string,
): AdmissionMetadata {
  const subject = object(payload.pull_request ?? payload.issue);
  const labels = Array.isArray(subject.labels)
    ? subject.labels
        .map((label) => object(label).name)
        .filter((name): name is string => typeof name === "string")
    : [];
  const headRef = object(subject.head).ref;
  const title = subject.title;
  const authorType = object(subject.user).type;
  return {
    title: typeof title === "string" ? title : "",
    headRef: typeof headRef === "string" ? headRef : null,
    labels,
    authorType: typeof authorType === "string" ? authorType : "Unknown",
    eventReason,
  };
}

const compiledPatterns = new WeakMap<readonly string[], readonly RegExp[]>();

function any(patterns: readonly string[] | undefined, values: readonly string[]): boolean {
  if (patterns === undefined) return true;
  let expressions = compiledPatterns.get(patterns);
  if (expressions === undefined) {
    expressions = patterns.map((pattern) => {
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
      return new RegExp(`^${escaped}$`, "iu");
    });
    compiledPatterns.set(patterns, expressions);
  }
  return expressions.some((expression) => values.some((value) => expression.test(value)));
}

export function matchAutomaticAdmissionFilter(
  filters: readonly AdmissionFilter[],
  metadata: AdmissionMetadata,
  manual: boolean,
): { readonly filterId: string; readonly reason: string } | null {
  if (manual) return null;
  for (const filter of filters) {
    if (
      any(filter.titles, [metadata.title]) &&
      any(filter.headRefs, metadata.headRef === null ? [] : [metadata.headRef]) &&
      any(filter.labels, metadata.labels) &&
      any(filter.authorTypes, [metadata.authorType]) &&
      any(filter.eventReasons, [metadata.eventReason])
    ) {
      return { filterId: filter.id, reason: filter.reason };
    }
  }
  return null;
}

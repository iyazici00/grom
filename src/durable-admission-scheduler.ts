import { randomUUID } from "node:crypto";
import type {
  CoordinatorRepository,
  DurableAdmissionBatch,
  PendingIssueDelivery,
  PendingReviewDelivery,
} from "./storage/repository.js";

type PendingDelivery = PendingReviewDelivery | PendingIssueDelivery;

export async function settleAdmissionBatch<T extends PendingDelivery>(input: {
  readonly repository: CoordinatorRepository;
  readonly workflow: "pull_request_review" | "issue_triage";
  readonly listSubject: () => readonly T[];
  readonly select: (deliveries: readonly T[]) => T;
  readonly isTerminal: (delivery: T) => boolean;
  readonly debounceMs: number;
  readonly maxDebounceMs: number;
  readonly manualSettleMs: number;
  readonly now: () => number;
  readonly wait: (waitMs: number) => Promise<void>;
  readonly onBatch: (delivery: T, batch: DurableAdmissionBatch) => void;
}): Promise<{
  readonly subject: readonly T[];
  readonly delivery: T;
  readonly batch: DurableAdmissionBatch;
}> {
  let subject = input.listSubject();
  if (subject.length === 0) throw new Error("scheduler subject became empty");
  let delivery = input.select(subject);
  const upsert = () => {
    const batch = input.repository.upsertAdmissionBatch({
      proposedBatchId: `${input.workflow}-batch:${randomUUID()}`,
      eventId: `${input.workflow}-batch-event:${randomUUID()}`,
      deliveryIds: subject.map(({ id }) => id),
      selectedDeliveryId: delivery.id,
      workflow: input.workflow,
      debounceMs: input.debounceMs,
      maxDebounceMs: input.maxDebounceMs,
      manualSettleMs: input.manualSettleMs,
      atMs: input.now(),
    });
    input.onBatch(delivery, batch);
    return batch;
  };
  let batch = upsert();
  while (!input.isTerminal(delivery)) {
    await input.wait(batch.quietDeadlineAtMs - Date.now());
    const refreshed = input.listSubject();
    if (refreshed.length === 0) break;
    const subjectIds = new Set(subject.map(({ id }) => id));
    const unchanged =
      refreshed.length === subject.length && refreshed.every(({ id }) => subjectIds.has(id));
    subject = refreshed;
    delivery = input.select(subject);
    if (unchanged) {
      // A wake-up without changes to this subject (a delivery for another subject) does not shorten the window.
      if (Date.now() >= batch.quietDeadlineAtMs) break;
      continue;
    }
    batch = upsert();
  }
  delivery = subject.find(({ id }) => id === batch.selectedDeliveryId) ?? input.select(subject);
  return { subject, delivery, batch };
}

export function selectOldestSubjectDelivery<
  T extends {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly receivedAtMs: number;
  },
>(pending: readonly T[]): T | undefined {
  const subjectKey = (delivery: T) =>
    `${delivery.installationId}:${delivery.repositoryId}:${delivery.subjectNumber}`;
  const firstReceived = new Map<string, number>();
  for (const delivery of pending) {
    const key = subjectKey(delivery);
    firstReceived.set(key, Math.min(firstReceived.get(key) ?? Infinity, delivery.receivedAtMs));
  }
  let selectedKey: string | undefined;
  let selectedAge = Infinity;
  for (const [key, age] of firstReceived) {
    if (age < selectedAge) {
      selectedAge = age;
      selectedKey = key;
    }
  }
  return pending.find((delivery) => subjectKey(delivery) === selectedKey);
}

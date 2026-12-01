import assert from "node:assert/strict";
import test from "node:test";
import { selectOldestSubjectDelivery } from "./durable-admission-scheduler.js";

const delivery = (subjectNumber: number, receivedAtMs: number) => ({
  installationId: "10",
  repositoryId: "20",
  subjectNumber,
  receivedAtMs,
});

test("FIFO admission picks the subject with the oldest first delivery", () => {
  const pending = [
    delivery(3, 90),
    delivery(3, 80),
    delivery(2, 50),
    delivery(1, 70),
    delivery(1, 1),
  ];
  assert.equal(selectOldestSubjectDelivery(pending)?.subjectNumber, 1);
  assert.equal(
    selectOldestSubjectDelivery(pending.filter(({ subjectNumber }) => subjectNumber !== 1))
      ?.subjectNumber,
    2,
  );
  assert.equal(selectOldestSubjectDelivery([]), undefined);
});

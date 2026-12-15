import { ExecutionError, ExecutionRecordStatus, type QueuedChildExecution } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import {
  buildFieldsOf,
  eligibilityArgumentsOf,
  ERASED,
  savedOf,
} from "../../src/stores/queue/queue-eligibility.js";

/**
 * #1465 (ADR-0043) on Redis: what a claim sends the server of the claimer's build and what a save
 * writes of the child's, before any script runs. A scripted client and the scripts' own behaviour on a
 * server are the other tests'.
 */
const child = (extra: Partial<QueuedChildExecution> = {}): QueuedChildExecution => ({
  ...{ tenantId: "default", executionId: "c-1", rootExecutionId: "root-1" },
  ...{ parentExecutionId: "root-1", rootWorkflow: "flow", workflow: "child", depth: 2 },
  ...{ status: ExecutionRecordStatus.Queued, run: "{}", queuedAt: new Date(0) },
  ...extra,
});

describe("the eligibility a claim sends (#1465)", () => {
  it("is `0` for a claimer with no build: no filter", () => {
    expect(eligibilityArgumentsOf(undefined)).toStrictEqual(["0"]);
  });

  it("is `1`, the rank, then each allowed pair flat, in the order given", () => {
    expect(
      eligibilityArgumentsOf({
        buildSequence: 3,
        entries: [
          { snapshotHash: "h1", entryKey: "a:a:n" },
          { snapshotHash: "h2", entryKey: "b:b:m" },
        ],
      }),
    ).toStrictEqual(["1", "3", "h1", "a:a:n", "h2", "b:b:m"]);
  });

  it("an empty allowlist is still a filter: `1` and the rank, no pair", () => {
    expect(eligibilityArgumentsOf({ buildSequence: 0, entries: [] })).toStrictEqual(["1", "0"]);
  });

  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, 2 ** 60])(
    "refuses a rank of %s before anything is sent: it would let a child through",
    (buildSequence) => {
      expect(() => eligibilityArgumentsOf({ buildSequence, entries: [] })).toThrow(
        StoreError.UnreadableRecord,
      );
    },
  );

  it("the refusal names the record and the field, never a value", () => {
    expect.assertions(3);
    try {
      eligibilityArgumentsOf({ buildSequence: Number.NaN, entries: [] });
    } catch (error) {
      expect(String(error)).toContain("claim eligibility");
      expect(String(error)).toContain("buildSequence");
      expect(String(error)).not.toContain("NaN");
    }
  });
});

describe("the build fields a save writes (#1465)", () => {
  it("writes the four as the row's text fields, the rank as digits", () => {
    expect(
      buildFieldsOf(
        child({ buildId: "v1", snapshotHash: "h1", buildSequence: 7, entryKey: "a:a:n" }),
      ),
    ).toStrictEqual({ buildId: "v1", snapshotHash: "h1", buildSequence: "7", entryKey: "a:a:n" });
  });

  it("writes none for a child that names no build", () => {
    expect(buildFieldsOf(child())).toStrictEqual({});
  });

  it("writes only the fields the child has: a rank of 0 and an empty text are values, not absences", () => {
    expect(buildFieldsOf(child({ buildSequence: 0, snapshotHash: "" }))).toStrictEqual({
      snapshotHash: "",
      buildSequence: "0",
    });
  });

  it.each([Number.NaN, -3, 0.5, Number.POSITIVE_INFINITY])(
    "refuses a rank of %s: a row that names a build with no rank is never claimed, and one that cannot be read is not written",
    (buildSequence) => {
      expect(() => buildFieldsOf(child({ snapshotHash: "h1", buildSequence }))).toThrow(
        StoreError.UnreadableRecord,
      );
    },
  );
});

describe("the refusals of a child a save cannot take (#1465, #1471)", () => {
  it("a rank that is no whole number names the queued child and the field, never the value", () => {
    expect.assertions(3);
    try {
      buildFieldsOf(child({ buildSequence: Number.NaN }));
    } catch (error) {
      expect(String(error)).toContain("queued child");
      expect(String(error)).toContain("buildSequence");
      expect(String(error)).not.toContain("NaN");
    }
  });

  it("SAVE's answer: 1 a saved child, 0 one already there, ERASED (-1, never 0) the refusal", () => {
    expect(ERASED).toBe(-1);
    expect(savedOf(1, child())).toBe(true);
    expect(savedOf(0, child())).toBe(false);
    expect(() => savedOf(ERASED, child())).toThrow(ExecutionError.Erased);
  });

  it("a save into an erased tree is refused as a write of its root: scope, tenant, root, never a business key", () => {
    expect.assertions(1);
    try {
      savedOf(ERASED, child({ tenantId: "t-9", rootExecutionId: "root-9" }));
    } catch (error) {
      expect(error).toMatchObject({
        scopeKey: "write",
        tenantId: "t-9",
        leaseExecutionId: "root-9",
        rootExecutionId: "root-9",
        token: 0,
        effect: "saveQueuedChild",
      });
    }
  });
});

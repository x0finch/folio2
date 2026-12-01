import { configure, type LogRecord } from "@logtape/logtape";
import { beforeEach, describe, expect, it } from "vitest";
import { afterResponse, afterResponseSettled } from "@/lib/server/platform/after-response";

const captured: LogRecord[] = [];

beforeEach(async () => {
  captured.length = 0;
  await configure({
    reset: true,
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [{ category: ["folio"], sinks: ["capture"], lowestLevel: "debug" }],
  });
});

describe("afterResponse", () => {
  it("does not wait for the work, and `afterResponseSettled` does", async () => {
    let finish = () => {};
    let done = false;
    afterResponse(
      new Promise<void>((resolve) => {
        finish = () => {
          done = true;
          resolve();
        };
      }),
    );
    expect(done).toBe(false);

    const settled = afterResponseSettled();
    finish();
    await settled;
    expect(done).toBe(true);
  });

  it("a failure is logged with its message and never becomes an unhandled rejection", async () => {
    afterResponse(Promise.reject(new Error("cache write failed")));
    await afterResponseSettled();

    const errors = captured.filter((record) => record.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.properties).toEqual({ error: "cache write failed" });
  });

  it("nothing pending: settles at once", async () => {
    await expect(afterResponseSettled()).resolves.toBeUndefined();
  });
});

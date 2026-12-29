import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatRunLogTime, normalizeRunLogEntry } from "../src/utils/runLogs.ts";

describe("runLogs normalization (Rust string & structured RunLogEntry)", () => {
  it("parses formatted Rust engine log strings with brackets in message body", () => {
    const e1 = normalizeRunLogEntry(
      "[2026-12-29T07:57:57Z] [INFO] [engine] Created run run_123 for workflow quickstart_demo"
    );
    assert.deepEqual(e1, {
      ts: "2026-12-29T07:57:57Z",
      level: "INFO",
      step_id: "engine",
      message: "Created run run_123 for workflow quickstart_demo",
    });
    assert.equal(formatRunLogTime(e1.ts), "07:57:57");

    const e2 = normalizeRunLogEntry(
      "[2026-12-29T07:57:58.412Z] [warn] [ai_review] payload has [nested] [brackets] inside"
    );
    assert.deepEqual(e2, {
      ts: "2026-12-29T07:57:58.412Z",
      level: "WARN",
      step_id: "ai_review",
      message: "payload has [nested] [brackets] inside",
    });
    assert.equal(formatRunLogTime(e2.ts), "07:57:58");

    const e3 = normalizeRunLogEntry("[2026-12-29T07:58:00Z] [error] [] Gate rejected");
    assert.deepEqual(e3, {
      ts: "2026-12-29T07:58:00Z",
      level: "ERROR",
      step_id: null,
      message: "Gate rejected",
    });
  });

  it("passes through structured RunLogEntry objects and handles unstructured fallback", () => {
    const obj = normalizeRunLogEntry({
      ts: "2026-12-29T08:00:01Z",
      level: "error",
      step_id: "step_a",
      message: "boom",
    });
    assert.deepEqual(obj, {
      ts: "2026-12-29T08:00:01Z",
      level: "ERROR",
      step_id: "step_a",
      message: "boom",
    });

    const plain = normalizeRunLogEntry("plain log line without brackets");
    assert.deepEqual(plain, {
      ts: "",
      level: "INFO",
      step_id: null,
      message: "plain log line without brackets",
    });

    assert.deepEqual(normalizeRunLogEntry(""), {
      ts: "",
      level: "INFO",
      step_id: null,
      message: "",
    });
    assert.equal(formatRunLogTime("09:12:34"), "09:12:34");
    assert.equal(formatRunLogTime(""), "");
  });
});

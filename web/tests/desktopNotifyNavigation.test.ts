import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  dispatchNotificationNavigate,
  registerNotificationNavigationHandler,
  resetDesktopNotifyDedupeForTest,
  resolveNotificationNavigation,
  shouldSuppressDuplicateNotify,
  type DesktopNotifyTarget,
  type InboxFilterTarget,
  type NotificationNavigationContext,
} from "../src/utils/desktopNotify.ts";

function makeCtx(overrides: Partial<NotificationNavigationContext> = {}) {
  const calls: string[] = [];
  const ctx: NotificationNavigationContext = {
    activeThreadId: null,
    activeSubSessionId: null,
    threads: [{ session_id: "sess-1" }, { session_id: "sess-2" }],
    delegations: [{ sub_session_id: "sub-99", parent_session_id: "sess-1" }],
    closeSettingsModal: () => calls.push("closeSettingsModal"),
    setActiveTab: (tab) => calls.push(`setActiveTab:${tab}`),
    selectThread: (sid) => calls.push(`selectThread:${sid}`),
    openSubSession: (parentId, subId) => calls.push(`openSubSession:${parentId ?? "null"}:${subId}`),
    closeSubSession: () => calls.push("closeSubSession"),
    selectRun: (runId) => {
      calls.push(`selectRun:${runId}`);
    },
    openInboxFilter: (filter: InboxFilterTarget) => calls.push(`openInboxFilter:${filter}`),
    focusPermissionDock: ({ sessionId, requestId }) =>
      calls.push(`focusPermissionDock:${sessionId}:${requestId ?? ""}`),
    ...overrides,
  };
  return { ctx, calls };
}

describe("desktopNotify deduplication & click-to-approval navigation", () => {
  beforeEach(() => {
    resetDesktopNotifyDedupeForTest();
  });

  it("suppresses duplicate dedupe keys within TTL and allows distinct keys or expired keys", () => {
    const t0 = 1_000_000;
    assert.equal(shouldSuppressDuplicateNotify("perm:req-1", t0, 60_000), false);
    assert.equal(shouldSuppressDuplicateNotify("perm:req-1", t0 + 100, 60_000), true);
    assert.equal(shouldSuppressDuplicateNotify("perm:req-2", t0 + 100, 60_000), false);
    assert.equal(shouldSuppressDuplicateNotify("perm:req-1", t0 + 60_001, 60_000), false);
    assert.equal(shouldSuppressDuplicateNotify(undefined, t0, 60_000), false);
  });

  it("queues early clicks before handler registration and delivers live clicks synchronously", () => {
    const received: Array<DesktopNotifyTarget | null> = [];
    dispatchNotificationNavigate({
      kind: "thread_permission",
      sessionId: "sess-1",
      requestId: "req-early",
    });

    const unsub = registerNotificationNavigationHandler((target) => {
      received.push(target);
    });
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], {
      kind: "thread_permission",
      sessionId: "sess-1",
      requestId: "req-early",
    });

    dispatchNotificationNavigate({ kind: "inbox", filter: "waiting_human", runId: "run-42" });
    assert.equal(received.length, 2);
    assert.deepEqual(received[1], { kind: "inbox", filter: "waiting_human", runId: "run-42" });
    unsub();
  });

  it("routes top-level thread permission clicks directly back to that thread and closes Settings/sub-session", () => {
    const { ctx, calls } = makeCtx({ activeSubSessionId: "sub-99" });
    resolveNotificationNavigation(
      { kind: "thread_permission", sessionId: "sess-2", requestId: "req-7" },
      ctx
    );
    assert.deepEqual(calls, [
      "closeSettingsModal",
      "closeSubSession",
      "setActiveTab:threads",
      "selectThread:sess-2",
      "focusPermissionDock:sess-2:req-7",
    ]);
  });

  it("routes delegated child sub-session permission clicks to parent thread + child sub-session", () => {
    const { ctx, calls } = makeCtx();
    resolveNotificationNavigation(
      { kind: "thread_permission", sessionId: "sub-99", requestId: "req-sub" },
      ctx
    );
    assert.deepEqual(calls, [
      "closeSettingsModal",
      "setActiveTab:threads",
      "selectThread:sess-1",
      "openSubSession:sess-1:sub-99",
      "focusPermissionDock:sub-99:req-sub",
    ]);
  });

  it("routes background workflow/bot run permission clicks to Approval Inbox filtered to pending_permission", () => {
    const { ctx, calls } = makeCtx();
    resolveNotificationNavigation(
      { kind: "thread_permission", sessionId: "node-sess-88", requestId: "req-node", runId: "run-88" },
      ctx
    );
    assert.deepEqual(calls, [
      "closeSettingsModal",
      "openInboxFilter:pending_permission",
      "setActiveTab:inbox",
      "focusPermissionDock:node-sess-88:req-node",
    ]);
  });

  it("routes L2 WAITING_HUMAN inbox notifications to InboxView with waiting_human filter and selects run", () => {
    const { ctx, calls } = makeCtx();
    resolveNotificationNavigation(
      { kind: "inbox", filter: "waiting_human", runId: "run-l2" },
      ctx
    );
    assert.deepEqual(calls, [
      "closeSettingsModal",
      "openInboxFilter:waiting_human",
      "selectRun:run-l2",
      "setActiveTab:inbox",
    ]);
  });

  it("routes reply-completed thread notifications back to the target thread", () => {
    const { ctx, calls } = makeCtx({ activeSubSessionId: "sub-99" });
    resolveNotificationNavigation({ kind: "thread", sessionId: "sess-1" }, ctx);
    assert.deepEqual(calls, [
      "closeSettingsModal",
      "closeSubSession",
      "setActiveTab:threads",
      "selectThread:sess-1",
    ]);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SupervisorSessionSummary } from "../src/types";
import {
  formatUltraCompactAgo,
  matchesSidebarFilter,
  resolveProjectCollapsed,
  sliceVisibleProjectThreads,
  sortRecentThreads,
  sortSidebarThreads,
} from "../src/utils/sidebarTree.ts";

function makeThread(
  id: string,
  opts: Partial<SupervisorSessionSummary> = {}
): SupervisorSessionSummary {
  return {
    session_id: id,
    provider_id: "agy-acp",
    title: `Thread ${id}`,
    status: "IDLE",
    updated_at: "2026-12-28T06:00:00Z",
    ...opts,
  } as SupervisorSessionSummary;
}

describe("sidebarTree helpers", () => {
  it("resolves smart default collapse with explicit override and filter override", () => {
    assert.equal(
      resolveProjectCollapsed({
        projectId: "p1",
        totalProjects: 2,
        explicitState: {},
        selectedProjectId: "p2",
        activeThreadProjectId: null,
        hasRunningOrWarn: false,
        hasFilterQuery: false,
      }),
      false
    );

    assert.equal(
      resolveProjectCollapsed({
        projectId: "p1",
        totalProjects: 4,
        explicitState: {},
        selectedProjectId: "p2",
        activeThreadProjectId: "p3",
        hasRunningOrWarn: false,
        hasFilterQuery: false,
      }),
      true
    );
    assert.equal(
      resolveProjectCollapsed({
        projectId: "p2",
        totalProjects: 4,
        explicitState: {},
        selectedProjectId: "p2",
        activeThreadProjectId: null,
        hasRunningOrWarn: false,
        hasFilterQuery: false,
      }),
      false
    );
    assert.equal(
      resolveProjectCollapsed({
        projectId: "p3",
        totalProjects: 4,
        explicitState: {},
        selectedProjectId: "p2",
        activeThreadProjectId: "p3",
        hasRunningOrWarn: false,
        hasFilterQuery: false,
      }),
      false
    );
    assert.equal(
      resolveProjectCollapsed({
        projectId: "p4",
        totalProjects: 4,
        explicitState: {},
        selectedProjectId: "p2",
        activeThreadProjectId: null,
        hasRunningOrWarn: true,
        hasFilterQuery: false,
      }),
      false
    );

    assert.equal(
      resolveProjectCollapsed({
        projectId: "p2",
        totalProjects: 4,
        explicitState: { p2: true },
        selectedProjectId: "p2",
        activeThreadProjectId: null,
        hasRunningOrWarn: false,
        hasFilterQuery: false,
      }),
      true
    );
    assert.equal(
      resolveProjectCollapsed({
        projectId: "p2",
        totalProjects: 4,
        explicitState: { p2: true },
        selectedProjectId: "p2",
        activeThreadProjectId: null,
        hasRunningOrWarn: false,
        hasFilterQuery: true,
      }),
      false
    );
  });

  it("caps project threads at 4 while keeping active and urgent threads visible", () => {
    const list = [
      makeThread("t1"),
      makeThread("t2"),
      makeThread("t3"),
      makeThread("t4"),
      makeThread("t5", { status: "RUNNING" }),
      makeThread("t6"),
      makeThread("t7"),
    ];
    const isUrgent = (t: SupervisorSessionSummary) => t.status === "RUNNING" || t.status === "WAITING_PERMISSION";

    const collapsed = sliceVisibleProjectThreads(list, {
      expanded: false,
      activeThreadId: "t7",
      isUrgent,
    });
    assert.deepEqual(
      collapsed.visible.map((t) => t.session_id),
      ["t1", "t2", "t3", "t4", "t5", "t7"]
    );
    assert.equal(collapsed.hiddenCount, 1);

    const expanded = sliceVisibleProjectThreads(list, {
      expanded: true,
      activeThreadId: "t7",
      isUrgent,
    });
    assert.equal(expanded.visible.length, 7);
    assert.equal(expanded.hiddenCount, 0);
  });

  it("sorts recent view: pinned first, urgent next, newest timestamp descending, excluding archived", () => {
    const list = [
      makeThread("old-normal", { updated_at: "2026-12-20T00:00:00Z" }),
      makeThread("new-normal", { updated_at: "2026-12-28T06:00:00Z" }),
      makeThread("archived", { updated_at: "2026-12-28T07:00:00Z" }),
      makeThread("urgent", { status: "WAITING_PERMISSION", updated_at: "2026-12-25T00:00:00Z" }),
      makeThread("pinned-old", { updated_at: "2026-12-10T00:00:00Z" }),
    ];
    const sorted = sortRecentThreads(list, {
      pinnedSet: new Set(["pinned-old"]),
      archivedSet: new Set(["archived"]),
      isUrgent: (t) => t.status === "RUNNING" || t.status === "WAITING_PERMISSION",
    });
    assert.deepEqual(
      sorted.map((t) => t.session_id),
      ["pinned-old", "urgent", "new-normal", "old-normal"]
    );
  });

  it("formats ultra-compact timestamps across zh and en buckets", () => {
    const now = Date.parse("2026-12-28T12:00:00Z");
    assert.equal(formatUltraCompactAgo("2026-12-28T11:59:30Z", "zh-CN", now), "刚刚");
    assert.equal(formatUltraCompactAgo("2026-12-28T11:59:30Z", "en-US", now), "now");
    assert.equal(formatUltraCompactAgo("2026-12-28T11:45:00Z", "zh-CN", now), "15m");
    assert.equal(formatUltraCompactAgo("2026-12-28T09:00:00Z", "en-US", now), "3h");
    assert.equal(formatUltraCompactAgo("2026-12-25T12:00:00Z", "zh-CN", now), "3d");
    assert.equal(formatUltraCompactAgo("2026-12-07T12:00:00Z", "zh-CN", now), "3w");
    assert.equal(formatUltraCompactAgo("2026-09-20T12:00:00Z", "en-US", now), "3mo");
    assert.equal(formatUltraCompactAgo("invalid", "zh-CN", now), "");
    assert.equal(formatUltraCompactAgo(undefined, "en-US", now), "");
  });

  it("matches case-insensitive sidebar filter queries across fields", () => {
    assert.equal(matchesSidebarFilter("", ["foo"]), true);
    assert.equal(matchesSidebarFilter("  w6729 ", ["W6729 代码分析"]), true);
    assert.equal(matchesSidebarFilter("dsh", ["title", null, "dsh-acp"]), true);
    assert.equal(matchesSidebarFilter("missing", ["W6855", "agy-acp"]), false);
  });

  it("sorts threads by updated, title, and created while keeping pinned first", () => {
    const list = [
      makeThread("b", { title: "B task", created_at: "2026-12-20T00:00:00Z", updated_at: "2026-12-28T05:00:00Z" }),
      makeThread("a", { title: "a task", created_at: "2026-12-27T00:00:00Z", updated_at: "2026-12-21T00:00:00Z" }),
      makeThread("p", { title: "Z pinned", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" }),
      makeThread("u", { title: "C urgent", status: "RUNNING", created_at: "2026-12-22T00:00:00Z", updated_at: "2026-12-22T00:00:00Z" }),
    ];
    const isUrgent = (t: SupervisorSessionSummary) => t.status === "RUNNING";
    const pinnedSet = new Set(["p"]);

    assert.deepEqual(
      sortSidebarThreads(list, { sortOrder: "updated", pinnedSet, isUrgent }).map((t) => t.session_id),
      ["p", "u", "b", "a"]
    );
    assert.deepEqual(
      sortSidebarThreads(list, { sortOrder: "title", pinnedSet, isUrgent }).map((t) => t.session_id),
      ["p", "a", "b", "u"]
    );
    assert.deepEqual(
      sortSidebarThreads(list, { sortOrder: "created", pinnedSet, isUrgent }).map((t) => t.session_id),
      ["p", "a", "u", "b"]
    );
  });

  it("supports cap=0 (show all) and cap=8 in sliceVisibleProjectThreads", () => {
    const list = Array.from({ length: 10 }, (_, i) => makeThread(`t${i + 1}`));
    const isUrgent = () => false;
    assert.equal(sliceVisibleProjectThreads(list, { expanded: false, isUrgent, cap: 0 }).visible.length, 10);
    assert.equal(sliceVisibleProjectThreads(list, { expanded: false, isUrgent, cap: 0 }).hiddenCount, 0);
    assert.equal(sliceVisibleProjectThreads(list, { expanded: false, isUrgent, cap: 8 }).visible.length, 8);
    assert.equal(sliceVisibleProjectThreads(list, { expanded: false, isUrgent, cap: 8 }).hiddenCount, 2);
  });
});

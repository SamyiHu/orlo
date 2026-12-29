import test from "node:test";
import assert from "node:assert/strict";
import { isSameNavEntry, useNavHistoryStore } from "../src/stores/navHistoryStore.ts";

test("navHistoryStore deduplicates consecutive routes and supports back/forward", () => {
  const store = useNavHistoryStore.getState();
  store.reset();

  // Initial route is threads/new-chat
  assert.equal(useNavHistoryStore.getState().index, 0);
  assert.equal(useNavHistoryStore.getState().entries.length, 1);

  // Recording identical entry is a no-op
  store.record({ tab: "threads", threadId: null });
  assert.equal(useNavHistoryStore.getState().entries.length, 1);

  // Navigate to thread -> plugins -> studio
  store.record({ tab: "threads", threadId: "t1" });
  store.record({ tab: "plugins", threadId: null });
  store.record({ tab: "studio", threadId: null, workflowId: "wf_a" });
  assert.equal(useNavHistoryStore.getState().entries.length, 4);
  assert.equal(useNavHistoryStore.getState().index, 3);

  // Back to plugins
  const b1 = store.stepBack();
  assert.equal(b1?.tab, "plugins");
  assert.equal(useNavHistoryStore.getState().restoring, true);
  // Record while restoring is ignored
  store.record({ tab: "plugins", threadId: null });
  store.finishRestore();
  assert.equal(useNavHistoryStore.getState().restoring, false);

  // Back to thread t1
  const b2 = store.stepBack();
  assert.equal(b2?.tab, "threads");
  assert.equal(b2?.threadId, "t1");
  store.finishRestore();

  // Forward to plugins
  const f1 = store.stepForward();
  assert.equal(f1?.tab, "plugins");
  store.finishRestore();

  // Pushing new branch truncates forward history (studio)
  store.record({ tab: "settings", threadId: null });
  assert.equal(useNavHistoryStore.getState().entries.length, 4);
  assert.equal(useNavHistoryStore.getState().entries[3]?.tab, "settings");
  assert.equal(store.stepForward(), null);
});

test("navHistoryStore caps history at 50 entries and compares tab-specific ids", () => {
  const store = useNavHistoryStore.getState();
  store.reset();

  for (let i = 0; i < 65; i++) {
    store.record({ tab: "threads", threadId: `thread_${i}` });
  }
  assert.equal(useNavHistoryStore.getState().entries.length, 50);
  assert.equal(useNavHistoryStore.getState().index, 49);
  assert.equal(useNavHistoryStore.getState().entries[49]?.threadId, "thread_64");

  assert.equal(
    isSameNavEntry(
      { tab: "studio", threadId: null, workflowId: "wf_1" },
      { tab: "studio", threadId: null, workflowId: "wf_2" }
    ),
    false
  );
  assert.equal(
    isSameNavEntry(
      { tab: "plugins", threadId: "ignored_a" },
      { tab: "plugins", threadId: "ignored_b" }
    ),
    true
  );
});

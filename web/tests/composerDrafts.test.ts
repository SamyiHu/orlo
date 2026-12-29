import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  COMPOSER_DRAFTS_STORAGE_KEY,
  EMPTY_THREAD_DRAFT,
  NEW_THREAD_DRAFT_KEY,
  NO_PROJECT_ID,
  resolveDraftKey,
  sanitizeComposerDraftsForStorage,
  useWorkbenchStore,
} from "../src/stores/workbenchStore.ts";
import type { ChatAttachment } from "../src/types.ts";

function makeAtt(id: string): ChatAttachment {
  return {
    id,
    name: `${id}.png`,
    mime_type: "image/png",
    path: `runs/_attachments/${id}.png`,
    url: `/api/attachments/${id}.png`,
    size_bytes: 1024,
  };
}

describe("useWorkbenchStore per-thread composer draft isolation (orlo#14)", () => {
  beforeEach(() => {
    useWorkbenchStore.setState({ composerDrafts: {} });
  });

  it("isolates text, chips, and attachments independently per thread and __new__", () => {
    const store = useWorkbenchStore.getState();

    store.setThreadDraftText("thr_a", "draft for thread A");
    store.setThreadDraftChips("thr_a", [
      { id: "file:a.ts", kind: "file", label: "a.ts", value: "a.ts" },
    ]);
    store.setThreadDraftAttachments("thr_a", [makeAtt("img_a")]);

    store.setThreadDraftText("thr_b", "draft for thread B");
    store.setThreadDraftText(null, "draft for new conversation");

    const drafts = useWorkbenchStore.getState().composerDrafts;
    assert.equal(drafts["thr_a"]?.text, "draft for thread A");
    assert.equal(drafts["thr_a"]?.chips.length, 1);
    assert.equal(drafts["thr_a"]?.attachments[0]?.id, "img_a");

    assert.equal(drafts["thr_b"]?.text, "draft for thread B");
    assert.deepEqual(drafts["thr_b"]?.chips, []);
    assert.deepEqual(drafts["thr_b"]?.attachments, []);

    assert.equal(drafts[NEW_THREAD_DRAFT_KEY]?.text, "draft for new conversation");
    assert.equal(drafts["thr_unseen"] ?? EMPTY_THREAD_DRAFT, EMPTY_THREAD_DRAFT);
  });

  it("supports functional attachment updaters across async uploads and clears only target thread", () => {
    const store = useWorkbenchStore.getState();
    store.setThreadDraftAttachments("thr_a", [makeAtt("tmp_1")]);
    // User switches to thr_b while thr_a upload finishes asynchronously
    store.setThreadDraftText("thr_b", "typing in B");
    store.setThreadDraftAttachments("thr_a", (prev) =>
      prev.map((a) => (a.id === "tmp_1" ? makeAtt("uploaded_1") : a))
    );

    let drafts = useWorkbenchStore.getState().composerDrafts;
    assert.equal(drafts["thr_a"]?.attachments[0]?.id, "uploaded_1");
    assert.equal(drafts["thr_b"]?.text, "typing in B");
    assert.equal(drafts["thr_b"]?.attachments.length, 0);

    // Clearing thr_a leaves thr_b intact
    store.clearThreadDraft("thr_a");
    drafts = useWorkbenchStore.getState().composerDrafts;
    assert.equal("thr_a" in drafts, false);
    assert.equal(drafts["thr_b"]?.text, "typing in B");
  });

  it("prunes deleted thread draft without affecting __new__ or sibling threads", () => {
    const store = useWorkbenchStore.getState();
    store.setThreadDraftText(null, "keep new");
    store.setThreadDraftText("thr_del", "to delete");
    store.setThreadDraftText("thr_keep", "keep me");

    store.pruneThreadDraft("thr_del");
    store.pruneThreadDraft(NEW_THREAD_DRAFT_KEY); // never prunes __new__ via pruneThreadDraft

    const drafts = useWorkbenchStore.getState().composerDrafts;
    assert.equal("thr_del" in drafts, false);
    assert.equal(drafts[NEW_THREAD_DRAFT_KEY]?.text, "keep new");
    assert.equal(drafts["thr_keep"]?.text, "keep me");
    assert.equal(resolveDraftKey("  "), NEW_THREAD_DRAFT_KEY);
    assert.equal(resolveDraftKey("thr_1"), "thr_1");
  });

  it("isolates new-thread drafts per project and isolates sub-session / run / copilot drafts", () => {
    const keyProjA = resolveDraftKey(null, "proj_a");
    const keyProjB = resolveDraftKey(null, "proj_b");
    const keyNoProj = resolveDraftKey(null, NO_PROJECT_ID);
    const keyThreadA = resolveDraftKey("thr_1", "proj_a");

    assert.equal(keyProjA, `${NEW_THREAD_DRAFT_KEY}:proj:proj_a`);
    assert.equal(keyProjB, `${NEW_THREAD_DRAFT_KEY}:proj:proj_b`);
    assert.equal(keyNoProj, NEW_THREAD_DRAFT_KEY);
    assert.equal(keyThreadA, "thr_1");

    const store = useWorkbenchStore.getState();
    store.setThreadDraftText(keyProjA, "new chat for project A");
    store.setThreadDraftText(keyProjB, "new chat for project B");
    store.setThreadDraftText("sub:sub_1", "steer subagent 1");
    store.setThreadDraftText("sub:sub_2", "steer subagent 2");
    store.setThreadDraftText("run:run_1", "inspect run 1");
    store.setThreadDraftText("copilot:wf_1", "edit workflow 1");

    // Pruning a deleted sub-session or thread never touches project-scoped new-thread drafts
    store.pruneThreadDraft(keyProjA);
    store.pruneThreadDraft("sub_1");

    const drafts = useWorkbenchStore.getState().composerDrafts;
    assert.equal(drafts[keyProjA]?.text, "new chat for project A");
    assert.equal(drafts[keyProjB]?.text, "new chat for project B");
    assert.equal("sub:sub_1" in drafts, false);
    assert.equal(drafts["sub:sub_2"]?.text, "steer subagent 2");
    assert.equal(drafts["run:run_1"]?.text, "inspect run 1");
    assert.equal(drafts["copilot:wf_1"]?.text, "edit workflow 1");
  });

  it("sanitizes drafts for durable localStorage persistence by dropping uploading/blob entries and capping count", () => {
    assert.equal(COMPOSER_DRAFTS_STORAGE_KEY, "wf_composer_drafts_v1");
    const sanitized = sanitizeComposerDraftsForStorage(
      {
        thr_keep: {
          text: "persist me across tab switch",
          chips: [{ id: "file:a.rs", kind: "file", label: "a.rs", value: "a.rs" }],
          attachments: [
            { ...makeAtt("done_1"), previewUrl: "blob:http://127.0.0.1/abc", uploading: false },
            { ...makeAtt("pending_1"), url: "", path: "", uploading: true },
          ],
        },
        thr_empty: {
          text: "",
          chips: [],
          attachments: [{ ...makeAtt("only_uploading"), url: "", path: "", uploading: true }],
        },
      },
      16
    );
    assert.equal(sanitized["thr_keep"]?.text, "persist me across tab switch");
    assert.equal(sanitized["thr_keep"]?.chips.length, 1);
    assert.equal(sanitized["thr_keep"]?.attachments.length, 1);
    assert.equal(sanitized["thr_keep"]?.attachments[0]?.id, "done_1");
    assert.equal(sanitized["thr_keep"]?.attachments[0]?.previewUrl, undefined);
    assert.equal("thr_empty" in sanitized, false);
  });
});

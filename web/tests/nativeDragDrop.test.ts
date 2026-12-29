import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createDropDeduper,
  normalizeTauriDragEvent,
  physicalToCssCoords,
} from "../src/utils/nativeDragDrop.ts";

describe("nativeDragDrop", () => {
  it("normalizes Tauri v2 onDragDropEvent payloads with Windows paths", () => {
    const out = normalizeTauriDragEvent({
      event: "tauri://drag-drop",
      payload: {
        type: "drop",
        paths: ["D:\\FTreport\\附件2：W1241B FT测试功能说明V0.3.docx", "  "],
        position: { x: 600, y: 800 },
      },
    });
    assert.deepEqual(out, {
      kind: "drop",
      paths: ["D:/FTreport/附件2：W1241B FT测试功能说明V0.3.docx"],
      x: 600,
      y: 800,
    });
  });

  it("normalizes raw event.listen tauri://drag-* payloads including leave with null payload", () => {
    assert.deepEqual(
      normalizeTauriDragEvent({
        event: "tauri://drag-enter",
        payload: {
          paths: ["C:\\temp\\a.txt"],
          position: { x: 10, y: 20 },
        },
      }),
      {
        kind: "enter",
        paths: ["C:/temp/a.txt"],
        x: 10,
        y: 20,
      }
    );

    assert.deepEqual(
      normalizeTauriDragEvent({
        event: "tauri://drag-over",
        payload: { position: { x: 15, y: 25 } },
      }),
      {
        kind: "over",
        paths: [],
        x: 15,
        y: 25,
      }
    );

    assert.deepEqual(
      normalizeTauriDragEvent({
        event: "tauri://drag-leave",
        payload: null,
      }),
      {
        kind: "leave",
        paths: [],
        x: undefined,
        y: undefined,
      }
    );
  });

  it("normalizes wf:native-drag CustomEvent detail and rejects invalid inputs", () => {
    assert.deepEqual(
      normalizeTauriDragEvent({
        kind: "drop",
        paths: ["D:\\a\\b.md"],
        x: 120,
        y: 340,
      }),
      {
        kind: "drop",
        paths: ["D:/a/b.md"],
        x: 120,
        y: 340,
      }
    );
    assert.equal(normalizeTauriDragEvent(null), null);
    assert.equal(normalizeTauriDragEvent({ event: "other" }), null);
  });

  it("scales physical coordinates by devicePixelRatio and optional CSS zoom", () => {
    const out = physicalToCssCoords(1650, 990, 1.5, 1.1);
    assert.ok(Math.abs(out.x - 1000) < 1e-6);
    assert.ok(Math.abs(out.y - 600) < 1e-6);

    const fallback = physicalToCssCoords(400, 200, 0, -1);
    assert.deepEqual(fallback, { x: 400, y: 200 });
  });

  it("deduplicates duplicate drop events inside the configured window", () => {
    const accept = createDropDeduper(250);
    assert.equal(accept(["D:\\a.txt", "D:\\b.txt"], 1000), true);
    assert.equal(accept(["D:/b.txt", "D:/a.txt"], 1100), false);
    assert.equal(accept(["D:/c.txt"], 1150), true);
    assert.equal(accept(["D:/c.txt"], 1500), true);
    assert.equal(accept([], 1600), false);
  });
});

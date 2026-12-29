import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  WF_FILE_REF_MIME,
  extractDroppedFileRefs,
  hasDroppableFileTransfer,
  localPathToFileUri,
  parseFileUriToRef,
  setFileRefDragData,
  type DataTransferLike,
} from "../src/utils/droppedFileRefs.ts";

function makeDT(entries: Record<string, string>, extraTypes: string[] = []): DataTransferLike {
  const types = [...Object.keys(entries), ...extraTypes];
  return {
    types,
    getData(format: string) {
      return entries[format] ?? "";
    },
  };
}

describe("droppedFileRefs", () => {
  it("detects droppable file transfers during dragover without blocking plain text", () => {
    assert.equal(hasDroppableFileTransfer(makeDT({}, ["Files"])), true);
    assert.equal(hasDroppableFileTransfer(makeDT({ [WF_FILE_REF_MIME]: "{}" })), true);
    assert.equal(hasDroppableFileTransfer(makeDT({ "text/uri-list": "file:///c:/a.rs" })), true);
    assert.equal(hasDroppableFileTransfer(makeDT({ "text/plain": "hello world" })), false);
  });

  it("round-trips in-app file refs with label and lineTag via setFileRefDragData", () => {
    const store: Record<string, string> = {};
    const dt = {
      effectAllowed: "",
      setData(k: string, v: string) {
        store[k] = v;
      },
    };
    setFileRefDragData(dt, {
      path: "C:\\Users\\SOC\\Desktop\\小程序\\workflow\\crates\\orlo-core\\src\\supervisor\\tests.rs",
      label: "supervisor/tests.rs",
      lineTag: "L10-L25",
    });

    assert.equal(dt.effectAllowed, "copyLink");
    assert.match(store["text/uri-list"], /^file:\/\/\/C:\/Users\/SOC\/Desktop\/.*#L10-L25$/);

    const extracted = extractDroppedFileRefs(makeDT(store));
    assert.deepEqual(extracted, [
      {
        path: "C:/Users/SOC/Desktop/小程序/workflow/crates/orlo-core/src/supervisor/tests.rs",
        label: "supervisor/tests.rs",
        lineTag: "L10-L25",
      },
    ]);
  });

  it("extracts cross-app file:/// links from text/uri-list enriched with HTML anchor label", () => {
    const encodedUri =
      "file:///c:/Users/SOC/Desktop/%E5%B0%8F%E7%A8%8B%E5%BA%8F/workflow/crates/orlo-core/src/supervisor/tests.rs";
    const dt = makeDT({
      "text/uri-list": `# dragged link\n${encodedUri}\n`,
      "text/html": `<a href="${encodedUri}"><span>supervisor/tests.rs</span></a>`,
      "text/plain": encodedUri,
    });

    const refs = extractDroppedFileRefs(dt);
    assert.deepEqual(refs, [
      {
        path: "c:/Users/SOC/Desktop/小程序/workflow/crates/orlo-core/src/supervisor/tests.rs",
        label: "supervisor/tests.rs",
      },
    ]);
  });

  it("extracts file:/// links from text/html alone when text/uri-list is omitted", () => {
    const dt = makeDT({
      "text/html": `<a href="file:///c:/repo/src/main.rs#L42">main.rs</a>`,
      "text/plain": "main.rs",
    });

    const refs = extractDroppedFileRefs(dt);
    assert.deepEqual(refs, [
      {
        path: "c:/repo/src/main.rs",
        label: "main.rs",
        lineTag: "L42",
      },
    ]);
  });

  it("extracts unambiguous absolute Windows/POSIX paths from text/plain while ignoring prose & web URLs", () => {
    assert.deepEqual(
      extractDroppedFileRefs(makeDT({ "text/plain": '"C:\\work\\foo.ts"' })),
      [{ path: "C:/work/foo.ts" }]
    );
    assert.deepEqual(
      extractDroppedFileRefs(makeDT({ "text/plain": "/Users/dev/project/app.rs#L12-L20" })),
      [{ path: "/Users/dev/project/app.rs", lineTag: "L12-L20" }]
    );
    assert.deepEqual(
      extractDroppedFileRefs(makeDT({ "text/uri-list": "https://example.com/docs", "text/plain": "https://example.com/docs" })),
      []
    );
    assert.deepEqual(
      extractDroppedFileRefs(makeDT({ "text/plain": "请帮我看看这个问题，谢谢" })),
      []
    );
  });

  it("handles file://localhost and UNC file:// URIs cleanly", () => {
    assert.deepEqual(parseFileUriToRef("file://localhost/C:/foo/bar.txt"), {
      path: "C:/foo/bar.txt",
      label: undefined,
      lineTag: undefined,
    });
    assert.deepEqual(parseFileUriToRef("file://fileserver/share/a.bin"), {
      path: "//fileserver/share/a.bin",
      label: undefined,
      lineTag: undefined,
    });
    assert.equal(localPathToFileUri("C:\\a\\b c.rs", "L5"), "file:///C:/a/b%20c.rs#L5");
  });
});

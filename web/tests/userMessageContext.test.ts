import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CODE_ONLY_PROMPT_SENTINEL,
  contextItemsToChips,
  parseUserMessageContent,
} from "../src/utils/userMessageContext.ts";

describe("userMessageContext (quoted code chips round-trip)", () => {
  it("parses code quote bullets with indented fenced snippets without leaking code into body", () => {
    const raw = [
      "【附加聚焦上下文】",
      "- 引用代码片段: `F:/repo/Config.h#L30` (Config.h · L30)",
      "  ```c",
      "  #define CFG_SC92F7593 0 // 中文注释",
      "  ```",
      "",
      "把这个宏改成 1",
    ].join("\n");

    const parsed = parseUserMessageContent(raw);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.body, "把这个宏改成 1");
    assert.equal(parsed.items[0].kind, "code");
    assert.equal(parsed.items[0].path, "F:/repo/Config.h");
    assert.equal(parsed.items[0].lineRange, "L30");
    assert.equal(parsed.items[0].language, "c");
    assert.equal(parsed.items[0].snippet, "#define CFG_SC92F7593 0 // 中文注释");

    const chips = contextItemsToChips(parsed.items);
    assert.equal(chips[0].kind, "code");
    assert.equal(chips[0].lineRange, "L30");
    assert.equal(chips[0].snippet, "#define CFG_SC92F7593 0 // 中文注释");
  });

  it("strips code-only sentinel and preserves body fenced code blocks untouched", () => {
    const chipOnly = [
      "【附加聚焦上下文】",
      "- 引用代码片段: `F:/repo/a.c#L10-L12` (a.c · L10-L12)",
      "  ```c",
      "  int a = 1;",
      "  int b = 2;",
      "  ```",
      "",
      CODE_ONLY_PROMPT_SENTINEL,
    ].join("\n");
    const parsedOnly = parseUserMessageContent(chipOnly);
    assert.equal(parsedOnly.body, "");
    assert.equal(parsedOnly.items[0].lineRange, "L10-L12");

    const normalBody = "看看这段代码：\n```c\nint x = 1;\n```";
    const parsedNormal = parseUserMessageContent(normalBody);
    assert.equal(parsedNormal.items.length, 0);
    assert.equal(parsedNormal.body, normalBody);
  });
});

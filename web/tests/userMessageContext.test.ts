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

  it("parses quoted browser element bullets with fenced snippets cleanly", () => {
    const raw = [
      "【附加聚焦上下文】",
      "- 引用网页元素: `https://example.com/login` (<button> #submit)",
      "  ```text",
      "  URL: https://example.com/login",
      "  Selector: #submit",
      "  Text: Sign in",
      "  ```",
      "",
      "为什么这个按钮点击没反应？",
    ].join("\n");

    const parsed = parseUserMessageContent(raw);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].kind, "browser");
    assert.equal(parsed.items[0].value, "https://example.com/login");
    assert.equal(parsed.items[0].label, "<button> #submit");
    assert.equal(
      parsed.items[0].snippet,
      "URL: https://example.com/login\nSelector: #submit\nText: Sign in"
    );
    assert.equal(parsed.body, "为什么这个按钮点击没反应？");

    const chips = contextItemsToChips(parsed.items);
    assert.equal(chips[0].kind, "browser");
    assert.equal(chips[0].label, "<button> #submit");
  });

  it("round-trips browser labels containing parentheses and console log quotes", () => {
    const raw = [
      "【附加聚焦上下文】",
      "- 引用网页元素: `https://example.com/list` (<a> div:nth-child(2) > a)",
      "- 引用浏览器日志: `https://example.com/list` (浏览器日志 (15 条))",
      "  ```text",
      "  [ERROR] boom",
      "  ```",
      "",
      CODE_ONLY_PROMPT_SENTINEL,
    ].join("\n");

    const parsed = parseUserMessageContent(raw);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].label, "<a> div:nth-child(2) > a");
    assert.equal(parsed.items[0].browserKind, "element");
    assert.equal(parsed.items[1].label, "浏览器日志 (15 条)");
    assert.equal(parsed.items[1].browserKind, "console");
    assert.equal(parsed.items[1].snippet, "[ERROR] boom");
    assert.equal(parsed.body, "");

    const chips = contextItemsToChips(parsed.items);
    assert.ok(chips[1].id.startsWith("browser:console:"));
    assert.ok(!chips[0].id.startsWith("browser:console:"));
  });

  it("parses and round-trips cross-thread @mention reference bullets cleanly", () => {
    const raw = [
      "【附加聚焦上下文】",
      "- 引用历史会话: `thr_abc1234567` (串口协议方案评审)",
      "",
      "基于刚才那场讨论，帮我写出实现方案",
    ].join("\n");

    const parsed = parseUserMessageContent(raw);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].kind, "thread");
    assert.equal(parsed.items[0].value, "thr_abc1234567");
    assert.equal(parsed.items[0].label, "串口协议方案评审");
    assert.equal(parsed.body, "基于刚才那场讨论，帮我写出实现方案");

    const chips = contextItemsToChips(parsed.items);
    assert.equal(chips[0].id, "thread:thr_abc1234567");
    assert.equal(chips[0].kind, "thread");
    assert.equal(chips[0].label, "串口协议方案评审");
    assert.equal(chips[0].value, "thr_abc1234567");
  });
});

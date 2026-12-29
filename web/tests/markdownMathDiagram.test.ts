import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  matchDisplayMathBlock,
  parseInlineMathSpan,
} from "../src/utils/markdownStream.ts";
import {
  buildAsciiDiagramModel,
  isAsciiDiagram,
  visualColWidth,
} from "../src/utils/asciiDiagram.ts";

describe("markdown math parser", () => {
  it("parses valid inline $...$ and \\(...\\) expressions", () => {
    const p1 = "假负载功耗 $P = U^2 / R = 9 / R$：";
    const idx1 = p1.indexOf("$");
    const m1 = parseInlineMathSpan(p1, idx1);
    assert.deepEqual(m1, {
      tex: "P = U^2 / R = 9 / R",
      endIdx: p1.indexOf("$", idx1 + 1) + 1,
    });

    const p2 = "计算 \\(I_{LED} = \\frac{V}{R}\\) 即可";
    const idx2 = p2.indexOf("\\(");
    const m2 = parseInlineMathSpan(p2, idx2);
    assert.deepEqual(m2, {
      tex: "I_{LED} = \\frac{V}{R}",
      endIdx: p2.indexOf("\\)") + 2,
    });

    const p3 = "$S(N)$: 多引擎有效并发加速比，复杂度 $O(n)$";
    assert.deepEqual(parseInlineMathSpan(p3, 0), { tex: "S(N)", endIdx: 6 });
    const idx3 = p3.indexOf("$O(n)$");
    assert.deepEqual(parseInlineMathSpan(p3, idx3), { tex: "O(n)", endIdx: idx3 + 6 });
  });

  it("rejects currency amounts, env vars, escaped dollar, and whitespace-padded spans", () => {
    assert.equal(parseInlineMathSpan("Price is $100 today", 9), null);
    assert.equal(parseInlineMathSpan("Range $5 + $10", 6), null);
    assert.equal(parseInlineMathSpan("Cost $5~$10", 5), null);
    assert.equal(parseInlineMathSpan("Use $HOME$ path", 4), null);
    assert.equal(parseInlineMathSpan("Escaped \\$P=U^2$", 9), null);
    assert.equal(parseInlineMathSpan("Spaced $ P = U^2 $", 7), null);
    assert.equal(parseInlineMathSpan("foo$x=1$", 3), null);
  });

  it("matches single-line and multi-line display math blocks", () => {
    assert.deepEqual(matchDisplayMathBlock(["$$E = mc^2$$"], 0), {
      tex: "E = mc^2",
      endLineIdx: 0,
    });
    assert.deepEqual(
      matchDisplayMathBlock(["\\[", "P = \\frac{U^2}{R}", "\\]"], 0),
      {
        tex: "P = \\frac{U^2}{R}",
        endLineIdx: 2,
      }
    );
    assert.equal(matchDisplayMathBlock(["$$a+b$$ trailing text"], 0), null);
  });
});

describe("ascii wiring diagram detector and parser", () => {
  const w6729Wiring = `+----------------+               +------------------------+
| 稳压源 CH1     |               | W6729 (SC92F6535P32R)  |
| 设 5.00 V      |               |        LQFP32          |
| 限流 100 mA    |               |                        |
|              + |-------------->| Pin 9  : VDD           |
|                |     |         |                        |
|                |  [0.1uF]      |                        |
|                |  (板上原有)   | 电流方向 --->          |
|              - |---+---------->| Pin 11 : VSS           |
+----------------+   |           |                        |
                     |           | Pin 21 : P1.4 (恒流)   |----+
                     |           |                        |    |
                     |           +------------------------+    |
                     |                                         |
                     |           红表笔 (mA孔)                 |
                     |           +---------------+             |
                     |           | 万用表 mA 档  |             |
                     |           | (读正数 mA)   |             |
                     |           +---------------+             |
                     |           黑表笔 (COM孔)                |
                     |                   |                     |
+----------------+   |                   |                     |
| 稳压源 CH2     |   |                   |                     |
| 设 3.00 V      |   |                   |                     |
|              + |---+---------+---------+---------------------+
|                |             |
|                |         +--------+
|                |         | 100 Ω  |  ← 假负载 (必接! 吃30mA)
|                |         +--------+
|                |             |
|              - |-------------+----- 公共 GND
+----------------+`;

  it("computes CJK visual column widths accurately", () => {
    assert.equal(visualColWidth("稳压源 CH1"), 10);
    assert.equal(visualColWidth("Pin 9 : VDD"), 11);
  });

  it("detects W6729 ASCII wiring diagram and ignores regular code/tables", () => {
    assert.equal(isAsciiDiagram("text", w6729Wiring), true);
    assert.equal(isAsciiDiagram("json", w6729Wiring), false);
    assert.equal(isAsciiDiagram("ts", "const a = 1 + 2;\nconst b = a | 3;"), false);
    assert.equal(
      isAsciiDiagram("text", "| col1 | col2 |\n|------|------|\n| a | b |"),
      false
    );
  });

  it("extracts boxes, wires, arrows, and labels from W6729 wiring diagram", () => {
    const model = buildAsciiDiagramModel(w6729Wiring);
    assert.equal(model.boxes.length, 5);
    assert.ok(model.lines.length >= 6);
    assert.ok(model.arrows.length >= 2);
    const allBoxText = model.boxes.flatMap((b) => b.lines.map((l) => l.text)).join(" ");
    assert.ok(allBoxText.includes("稳压源 CH1"));
    assert.ok(allBoxText.includes("W6729"));
    assert.ok(allBoxText.includes("万用表 mA 档"));
    assert.ok(allBoxText.includes("稳压源 CH2"));
    assert.ok(allBoxText.includes("100 Ω"));
    const allLabels = model.labels.map((l) => l.text).join(" ");
    assert.ok(allLabels.includes("[0.1uF]"));
    assert.ok(allLabels.includes("红表笔"));
    assert.ok(allLabels.includes("公共 GND"));
  });
});

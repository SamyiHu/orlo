export interface AsciiBox {
  id: string;
  c1: number;
  c2: number;
  r1: number;
  r2: number;
  x: number;
  y: number;
  width: number;
  height: number;
  lines: Array<{
    text: string;
    x: number;
    y: number;
    anchor: "start" | "middle";
  }>;
}

export interface AsciiLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface AsciiArrow {
  points: string;
}

export interface AsciiLabel {
  text: string;
  x: number;
  y: number;
}

export interface AsciiDiagramModel {
  width: number;
  height: number;
  cellW: number;
  cellH: number;
  boxes: AsciiBox[];
  lines: AsciiLine[];
  arrows: AsciiArrow[];
  labels: AsciiLabel[];
}

const ASCII_DIAGRAM_LANGS = new Set([
  "",
  "text",
  "txt",
  "plain",
  "plaintext",
  "ascii",
  "diagram",
  "schematic",
  "box",
  "art",
]);

export function isWideChar(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

export function visualColWidth(str: string): number {
  let w = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0) ?? 0;
    w += isWideChar(cp) ? 2 : 1;
  }
  return w;
}

export function isAsciiDiagram(lang: string, code: string): boolean {
  const normLang = (lang || "").trim().toLowerCase();
  if (!ASCII_DIAGRAM_LANGS.has(normLang)) return false;
  const lines = code.replace(/\r/g, "").split("\n");
  if (lines.length < 3) return false;

  const unicodeBoxMatches = code.match(/[┌┐└┘├┤┬┴┼─│═║╔╗╚╝]/g);
  if (unicodeBoxMatches && unicodeBoxMatches.length >= 4) return true;

  const asciiBorders = code.match(/\+[-=]{2,}\+/g);
  const vbarLines = lines.filter((l) => l.includes("|") || l.includes("│")).length;
  if (asciiBorders && asciiBorders.length >= 2 && vbarLines >= 2) return true;

  const arrowMatches = code.match(/(?:---+>|<-+---|-->|<--|──+>|<-+──)/g);
  if (arrowMatches && arrowMatches.length >= 2 && vbarLines >= 2) return true;

  return false;
}

interface PlacedChar {
  ch: string;
  col: number;
  width: 1 | 2;
}

const H_CORNERS = new Set(["+", "┌", "┐", "└", "┘", "├", "┤", "┬", "┴", "┼", "╔", "╗", "╚", "╝"]);
const H_SEG = new Set(["-", "─", "═"]);
const V_SEG = new Set(["|", "│", "║"]);
const TOP_LEFT = new Set(["+", "┌", "╔", "├", "┬", "┼"]);
const TOP_RIGHT = new Set(["+", "┐", "╗", "┤", "┬", "┼"]);
const BOT_LEFT = new Set(["+", "└", "╚", "├", "┴", "┼"]);
const BOT_RIGHT = new Set(["+", "┘", "╝", "┤", "┴", "┼"]);

const ARROW_CHARS = new Set(["→", "←", "↑", "↓", "▶", "◀", "▲", "▼"]);

function toGrid(rawLines: string[]): { grid: string[][]; widthCols: number; rows: number } {
  const rows = rawLines.length;
  const placed: PlacedChar[][] = [];
  let maxCol = 0;
  for (const raw of rawLines) {
    const arr: PlacedChar[] = [];
    let col = 0;
    for (const ch of raw) {
      const cp = ch.codePointAt(0) ?? 0;
      const w: 1 | 2 = isWideChar(cp) ? 2 : 1;
      arr.push({ ch, col, width: w });
      col += w;
    }
    if (col > maxCol) maxCol = col;
    placed.push(arr);
  }
  const grid: string[][] = placed.map((row) => {
    const cells = new Array<string>(maxCol).fill(" ");
    for (const pc of row) {
      cells[pc.col] = pc.ch;
      if (pc.width === 2 && pc.col + 1 < maxCol) {
        cells[pc.col + 1] = ""; // continuation slot for wide char
      }
    }
    return cells;
  });
  return { grid, widthCols: maxCol, rows };
}

function readSliceText(grid: string[][], r: number, cStart: number, cEnd: number): string {
  let out = "";
  for (let c = cStart; c < cEnd; c++) {
    const v = grid[r]?.[c];
    if (v && v.length > 0) out += v;
  }
  return out;
}

function findWallNear(
  grid: string[][],
  r: number,
  targetCol: number,
  charset: Set<string>,
  tol: number
): number {
  const width = grid[r]?.length ?? 0;
  for (let d = 0; d <= tol; d++) {
    if (d === 0) {
      if (targetCol >= 0 && targetCol < width && charset.has(grid[r][targetCol])) return targetCol;
    } else {
      const right = targetCol + d;
      if (right >= 0 && right < width && charset.has(grid[r][right])) return right;
      const left = targetCol - d;
      if (left >= 0 && left < width && charset.has(grid[r][left])) return left;
    }
  }
  return -1;
}

function isHorizontalBorderSpan(grid: string[][], r: number, c1: number, c2: number): boolean {
  let segCount = 0;
  for (let c = c1 + 1; c < c2; c++) {
    const ch = grid[r][c];
    if (H_SEG.has(ch)) {
      segCount += 1;
    } else if (!H_CORNERS.has(ch)) {
      return false;
    }
  }
  return segCount >= 2;
}

function arrowPolygon(cx: number, cy: number, dir: "right" | "left" | "up" | "down"): string {
  const s = 4.5;
  if (dir === "right") return `${cx - s},${cy - s} ${cx + s},${cy} ${cx - s},${cy + s}`;
  if (dir === "left") return `${cx + s},${cy - s} ${cx - s},${cy} ${cx + s},${cy + s}`;
  if (dir === "up") return `${cx - s},${cy + s} ${cx},${cy - s} ${cx + s},${cy + s}`;
  return `${cx - s},${cy - s} ${cx},${cy + s} ${cx + s},${cy - s}`;
}

export function buildAsciiDiagramModel(code: string): AsciiDiagramModel {
  const cellW = 8.4;
  const cellH = 20;
  const padX = 20;
  const padY = 18;

  const rawLines = code.replace(/\r/g, "").split("\n");
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === "") rawLines.pop();
  while (rawLines.length > 0 && rawLines[0].trim() === "") rawLines.shift();

  const { grid, widthCols, rows } = toGrid(rawLines);
  const consumed: boolean[][] = Array.from({ length: rows }, () =>
    new Array<boolean>(widthCols).fill(false)
  );
  const wallMask: boolean[][] = Array.from({ length: rows }, () =>
    new Array<boolean>(widthCols).fill(false)
  );

  // 1. Detect closed rectangular boxes (tolerating +/- 2 cols right-wall CJK drift)
  const boxes: AsciiBox[] = [];
  for (let r1 = 0; r1 < rows - 2; r1++) {
    for (let c1 = 0; c1 < widthCols - 3; c1++) {
      if (consumed[r1][c1] || !TOP_LEFT.has(grid[r1][c1])) continue;
      // Find nearest valid top-right corner along r1
      for (let c2 = c1 + 3; c2 < widthCols; c2++) {
        if (consumed[r1][c2]) break;
        const ch = grid[r1][c2];
        if (H_SEG.has(ch)) continue;
        if (!TOP_RIGHT.has(ch)) break;
        if (!isHorizontalBorderSpan(grid, r1, c1, c2)) continue;

        // Walk downward verifying vertical walls and bottom border
        let foundR2 = -1;
        const rowRightWalls: number[] = [];
        for (let r = r1 + 1; r < rows; r++) {
          const leftOk = V_SEG.has(grid[r][c1]);
          const botLeftOk = BOT_LEFT.has(grid[r][c1]);
          if (botLeftOk && r >= r1 + 2) {
            const br = findWallNear(grid, r, c2, BOT_RIGHT, 2);
            if (br > c1 + 2 && isHorizontalBorderSpan(grid, r, c1, br)) {
              foundR2 = r;
              rowRightWalls.push(br);
              break;
            }
          }
          if (!leftOk) break;
          const rw = findWallNear(grid, r, c2, V_SEG, 2);
          if (rw <= c1 + 2) break;
          rowRightWalls.push(rw);
        }

        if (foundR2 >= r1 + 2) {
          // Ensure candidate box interior doesn't overlap an already claimed box
          let overlap = false;
          for (let r = r1 + 1; r < foundR2 && !overlap; r++) {
            for (let c = c1 + 1; c < c2; c++) {
              if (consumed[r][c]) {
                overlap = true;
                break;
              }
            }
          }
          if (overlap) continue;

          // Compute canonical snapped box bounds
          const snappedC2 = Math.max(c2, ...rowRightWalls);
          const x = padX + c1 * cellW + cellW / 2;
          const y = padY + r1 * cellH + cellH / 2;
          const width = (snappedC2 - c1) * cellW;
          const height = (foundR2 - r1) * cellH;

          // Mark walls and interior as consumed
          for (let c = c1; c <= c2; c++) {
            consumed[r1][c] = true;
            wallMask[r1][c] = true;
          }
          const br = rowRightWalls[rowRightWalls.length - 1];
          for (let c = c1; c <= br; c++) {
            consumed[foundR2][c] = true;
            wallMask[foundR2][c] = true;
          }

          const innerLines: AsciiBox["lines"] = [];
          for (let r = r1 + 1; r < foundR2; r++) {
            const rw = rowRightWalls[r - r1 - 1];
            const rawInner = readSliceText(grid, r, c1 + 1, rw);
            const trimmed = rawInner.trim();
            if (trimmed) {
              const leadingWs = rawInner.length - rawInner.trimStart().length;
              const trailingWs = rawInner.length - rawInner.trimEnd().length;
              const isCentered = Math.abs(leadingWs - trailingWs) <= 2 || leadingWs >= 3;
              innerLines.push({
                text: trimmed,
                x: isCentered ? x + width / 2 : x + 12,
                y: padY + r * cellH + cellH / 2 + 4,
                anchor: isCentered ? "middle" : "start",
              });
            }
            for (let c = c1; c <= rw; c++) {
              consumed[r][c] = true;
              if (c === c1 || c === rw) wallMask[r][c] = true;
            }
          }

          boxes.push({
            id: `box_${boxes.length}`,
            c1,
            c2: snappedC2,
            r1,
            r2: foundR2,
            x,
            y,
            width,
            height,
            lines: innerLines,
          });
          break;
        }
      }
    }
  }

  const isConnH = (r: number, c: number): boolean => {
    const ch = grid[r]?.[c];
    if (!ch) return false;
    return H_SEG.has(ch) || H_CORNERS.has(ch) || ch === ">" || ch === "<" || ch === "→" || ch === "←";
  };
  const isConnV = (r: number, c: number): boolean => {
    const ch = grid[r]?.[c];
    if (!ch) return false;
    return V_SEG.has(ch) || H_CORNERS.has(ch) || ch === "^" || ch === "v" || ch === "↑" || ch === "↓";
  };

  // 2. Detect outside arrows
  const arrows: AsciiArrow[] = [];
  const arrowMask: boolean[][] = Array.from({ length: rows }, () =>
    new Array<boolean>(widthCols).fill(false)
  );
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < widthCols; c++) {
      if (consumed[r][c]) continue;
      const ch = grid[r][c];
      const cx = padX + c * cellW + cellW / 2;
      const cy = padY + r * cellH + cellH / 2;
      if (ch === ">" && (isConnH(r, c - 1) || isConnH(r, c + 1))) {
        arrows.push({ points: arrowPolygon(cx, cy, "right") });
        arrowMask[r][c] = true;
      } else if (ch === "<" && (isConnH(r, c - 1) || isConnH(r, c + 1))) {
        arrows.push({ points: arrowPolygon(cx, cy, "left") });
        arrowMask[r][c] = true;
      } else if (ch === "^" && (isConnV(r + 1, c) || isConnV(r - 1, c))) {
        arrows.push({ points: arrowPolygon(cx, cy, "up") });
        arrowMask[r][c] = true;
      } else if (
        ch === "v" &&
        isConnV(r - 1, c) &&
        (!grid[r][c - 1] || grid[r][c - 1] === " ") &&
        (!grid[r][c + 1] || grid[r][c + 1] === " ")
      ) {
        arrows.push({ points: arrowPolygon(cx, cy, "down") });
        arrowMask[r][c] = true;
      } else if (ARROW_CHARS.has(ch) && !isWideChar(ch.codePointAt(0) ?? 0)) {
        // Keep unicode arrows inside text phrases (e.g. "← 假负载") as text; draw SVG arrow only when wired
        const touchesWire = isConnH(r, c - 1) || isConnH(r, c + 1) || isConnV(r - 1, c) || isConnV(r + 1, c);
        if (touchesWire) {
          const dir =
            ch === "→" || ch === "▶"
              ? "right"
              : ch === "←" || ch === "◀"
                ? "left"
                : ch === "↑" || ch === "▲"
                  ? "up"
                  : "down";
          arrows.push({ points: arrowPolygon(cx, cy, dir) });
          arrowMask[r][c] = true;
        }
      }
    }
  }

  // 3. Extract outside horizontal & vertical wire runs
  const lines: AsciiLine[] = [];
  for (let r = 0; r < rows; r++) {
    let c = 0;
    while (c < widthCols) {
      if (consumed[r][c] || arrowMask[r][c]) {
        c += 1;
        continue;
      }
      const ch = grid[r][c];
      if (!H_SEG.has(ch) && !(H_CORNERS.has(ch) && (isConnH(r, c - 1) || isConnH(r, c + 1)))) {
        c += 1;
        continue;
      }
      let start = c;
      let end = c;
      let hasSeg = H_SEG.has(ch);
      while (end + 1 < widthCols && !consumed[r][end + 1]) {
        const next = grid[r][end + 1];
        if (H_SEG.has(next)) {
          hasSeg = true;
          end += 1;
        } else if (H_CORNERS.has(next)) {
          end += 1;
        } else {
          break;
        }
      }
      if (hasSeg) {
        // Extend half-cell into adjacent box wall or arrow tip so joints are seamless
        const extStart =
          start > 0 && (wallMask[r][start - 1] || arrowMask[r][start - 1]) ? start - 1 : start;
        const extEnd =
          end + 1 < widthCols && (wallMask[r][end + 1] || arrowMask[r][end + 1]) ? end + 1 : end;
        const y = padY + r * cellH + cellH / 2;
        lines.push({
          x1: padX + extStart * cellW + (extStart === start ? 0 : cellW / 2),
          y1: y,
          x2: padX + extEnd * cellW + (extEnd === end ? cellW : cellW / 2),
          y2: y,
        });
      }
      c = end + 1;
    }
  }

  for (let c = 0; c < widthCols; c++) {
    let r = 0;
    while (r < rows) {
      if (consumed[r][c] || arrowMask[r][c]) {
        r += 1;
        continue;
      }
      const ch = grid[r][c];
      if (!V_SEG.has(ch) && !(H_CORNERS.has(ch) && (isConnV(r - 1, c) || isConnV(r + 1, c)))) {
        r += 1;
        continue;
      }
      let start = r;
      let end = r;
      let hasSeg = V_SEG.has(ch);
      while (end + 1 < rows && !consumed[end + 1][c]) {
        const next = grid[end + 1][c];
        if (V_SEG.has(next)) {
          hasSeg = true;
          end += 1;
        } else if (H_CORNERS.has(next)) {
          end += 1;
        } else {
          break;
        }
      }
      if (hasSeg) {
        const extStart =
          start > 0 && (wallMask[start - 1][c] || arrowMask[start - 1][c]) ? start - 1 : start;
        const extEnd =
          end + 1 < rows && (wallMask[end + 1][c] || arrowMask[end + 1][c]) ? end + 1 : end;
        const x = padX + c * cellW + cellW / 2;
        lines.push({
          x1: x,
          y1: padY + extStart * cellH + (extStart === start ? 0 : cellH / 2),
          x2: x,
          y2: padY + extEnd * cellH + (extEnd === end ? cellH : cellH / 2),
        });
      }
      r = end + 1;
    }
  }

  // 4. Extract outside floating text labels
  const labels: AsciiLabel[] = [];
  const isPureWire = (r: number, c: number) => {
    const ch = grid[r][c];
    if (!ch || ch === "") return false;
    if (arrowMask[r][c]) return true;
    if (H_SEG.has(ch) || V_SEG.has(ch)) return true;
    if (H_CORNERS.has(ch)) {
      return isConnH(r, c - 1) || isConnH(r, c + 1) || isConnV(r - 1, c) || isConnV(r + 1, c);
    }
    return false;
  };

  for (let r = 0; r < rows; r++) {
    let c = 0;
    while (c < widthCols) {
      if (consumed[r][c] || isPureWire(r, c) || grid[r][c] === " " || grid[r][c] === "") {
        c += 1;
        continue;
      }
      const start = c;
      let text = "";
      let wsRun = 0;
      let end = c;
      while (c < widthCols && !consumed[r][c] && !isPureWire(r, c)) {
        const ch = grid[r][c];
        if (ch === " ") {
          wsRun += 1;
          if (wsRun >= 2) break;
          text += ch;
        } else {
          wsRun = 0;
          if (ch !== "") text += ch;
          end = c;
        }
        c += 1;
      }
      const cleaned = text.trim();
      if (cleaned) {
        labels.push({
          text: cleaned,
          x: padX + start * cellW,
          y: padY + r * cellH + cellH / 2 + 4,
        });
      }
      if (c <= end) c = end + 1;
    }
  }

  return {
    width: Math.max(240, Math.ceil(widthCols * cellW + padX * 2)),
    height: Math.max(100, Math.ceil(rows * cellH + padY * 2)),
    cellW,
    cellH,
    boxes,
    lines,
    arrows,
    labels,
  };
}

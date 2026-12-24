export type ShortcutScope = "global" | "daily" | "studio";

export type ShortcutId =
  | "global.quickSearch"
  | "global.shortcutsGuide"
  | "global.toggleSidebar"
  | "global.newThread"
  | "global.toggleTerminal"
  | "global.perfHud"
  | "global.zoomIn"
  | "global.zoomOut"
  | "global.zoomReset"
  | "daily.toggleDiff"
  | "daily.rewindMessage"
  | "daily.deleteThread"
  | "studio.copilot"
  | "studio.save"
  | "studio.autoLayout"
  | "studio.fitView"
  | "studio.undo"
  | "studio.redo"
  | "studio.duplicate";

export interface ShortcutDef {
  id: ShortcutId;
  scope: ShortcutScope;
  label: string;
  detail: string;
  defaultCombo: string;
  /** Allow binding a single key without Ctrl/Alt (e.g. F-keys). Defaults to false. */
  allowSingleKey?: boolean;
}

export const SHORTCUT_SCOPE_META: Record<
  ShortcutScope,
  { title: string; subtitle: string }
> = {
  global: {
    title: "全局导航与面板",
    subtitle: "在任意视图下生效的检索、侧栏、终端与缩放快捷键",
  },
  daily: {
    title: "日常会话与审阅",
    subtitle: "在日常会话工作台中生效的变更抽屉、消息撤回与会话管理",
  },
  studio: {
    title: "工作流画布",
    subtitle: "在工作流 DAG 编排画布中生效的保存、AI 副驾、排版与撤回操作",
  },
};

export const SHORTCUT_CATALOG: readonly ShortcutDef[] = [
  // Global
  {
    id: "global.quickSearch",
    scope: "global",
    label: "全局快捷搜索",
    detail: "检索日常会话、工作流、自动化任务与快捷指令",
    defaultCombo: "Ctrl+K",
  },
  {
    id: "global.shortcutsGuide",
    scope: "global",
    label: "打开快捷键速查",
    detail: "随时打开或收起当前快捷键参考表",
    defaultCombo: "Ctrl+/",
  },
  {
    id: "global.toggleSidebar",
    scope: "global",
    label: "折叠 / 展开侧边栏",
    detail: "在专注编辑与完整侧栏间快速切换",
    defaultCombo: "Ctrl+B",
  },
  {
    id: "global.newThread",
    scope: "global",
    label: "新建日常会话",
    detail: "在当前项目中立即开启新对话",
    defaultCombo: "Ctrl+N",
  },
  {
    id: "global.toggleTerminal",
    scope: "global",
    label: "切换本地终端",
    detail: "任意页面一键唤起或收起底部 ConPTY 终端",
    defaultCombo: "Ctrl+`",
  },
  {
    id: "global.perfHud",
    scope: "global",
    label: "性能调试面板",
    detail: "查看实时 FPS、内存占用与慢请求",
    defaultCombo: "Ctrl+Shift+P",
  },
  {
    id: "global.zoomIn",
    scope: "global",
    label: "放大界面",
    detail: "递增全局界面缩放比例",
    defaultCombo: "Ctrl+=",
  },
  {
    id: "global.zoomOut",
    scope: "global",
    label: "缩小界面",
    detail: "递减全局界面缩放比例",
    defaultCombo: "Ctrl+-",
  },
  {
    id: "global.zoomReset",
    scope: "global",
    label: "恢复自动缩放",
    detail: "重置界面缩放为按屏幕自动适配",
    defaultCombo: "Ctrl+0",
  },
  // Daily workbench
  {
    id: "daily.toggleDiff",
    scope: "daily",
    label: "切换 Git 变更抽屉",
    detail: "快速展开或收起右侧 Diff 与快捷脚本面板",
    defaultCombo: "Ctrl+Shift+D",
  },
  {
    id: "daily.rewindMessage",
    scope: "daily",
    label: "撤回最近一条消息",
    detail: "将最后一条用户消息退回输入框重新编辑",
    defaultCombo: "Alt+Z",
  },
  {
    id: "daily.deleteThread",
    scope: "daily",
    label: "删除当前会话",
    detail: "软删除当前会话，5 秒内可点击撤回或按 Ctrl+Z 恢复",
    defaultCombo: "Ctrl+Shift+Backspace",
  },
  // Studio canvas
  {
    id: "studio.copilot",
    scope: "studio",
    label: "唤起画布 AI 副驾",
    detail: "用自然语言增删节点、修改连线或重构流程",
    defaultCombo: "Ctrl+I",
  },
  {
    id: "studio.save",
    scope: "studio",
    label: "校验并保存工作流",
    detail: "立即校验并持久化当前画布与节点配置",
    defaultCombo: "Ctrl+S",
  },
  {
    id: "studio.autoLayout",
    scope: "studio",
    label: "自动整理布局",
    detail: "重排节点层级并消除连线穿卡",
    defaultCombo: "Ctrl+Shift+L",
  },
  {
    id: "studio.fitView",
    scope: "studio",
    label: "自适应居中视图",
    detail: "缩放并居中展示整张工作流图",
    defaultCombo: "Ctrl+Shift+F",
  },
  {
    id: "studio.undo",
    scope: "studio",
    label: "撤回画布修改",
    detail: "撤回删除、连线、属性编辑与节点拖拽位移",
    defaultCombo: "Ctrl+Z",
  },
  {
    id: "studio.redo",
    scope: "studio",
    label: "重做画布修改",
    detail: "恢复刚刚撤回的画布操作",
    defaultCombo: "Ctrl+Shift+Z",
  },
  {
    id: "studio.duplicate",
    scope: "studio",
    label: "克隆选中节点",
    detail: "在偏移位置创建独立节点副本（支持撤回）",
    defaultCombo: "Ctrl+D",
  },
] as const;

export const SHORTCUT_BY_ID: Record<ShortcutId, ShortcutDef> = SHORTCUT_CATALOG.reduce(
  (acc, def) => {
    acc[def.id] = def;
    return acc;
  },
  {} as Record<ShortcutId, ShortcutDef>
);

let recordingActive = false;

export function setShortcutRecording(active: boolean): void {
  recordingActive = active;
}

export function isRecordingShortcut(): boolean {
  return recordingActive;
}

const MODIFIER_KEYS = new Set([
  "control",
  "ctrl",
  "meta",
  "cmd",
  "command",
  "alt",
  "option",
  "shift",
]);

const SPECIAL_KEY_MAP: Record<string, string> = {
  " ": "Space",
  space: "Space",
  spacebar: "Space",
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  del: "Delete",
  delete: "Delete",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
  plus: "=",
  "+": "=",
};

const CODE_TO_KEY: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  NumpadAdd: "=",
  NumpadSubtract: "-",
  Numpad0: "0",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Space: "Space",
  Backspace: "Backspace",
  Delete: "Delete",
  Enter: "Enter",
  Tab: "Tab",
  Escape: "Escape",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
};

function normalizeMainKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (MODIFIER_KEYS.has(lower)) return null;
  if (SPECIAL_KEY_MAP[lower]) return SPECIAL_KEY_MAP[lower];
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) return trimmed.toUpperCase();
  return trimmed[0].toUpperCase() + trimmed.slice(1);
}

/**
 * Normalize a shortcut string into canonical form: `Ctrl+Alt+Shift+Key`.
 * Returns `""` for empty/disabled bindings, or `null` if invalid.
 */
export function normalizeCombo(raw: string): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";

  const parts: string[] = [];
  let buf = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "+" && buf.trim().length > 0) {
      parts.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.trim().length > 0) parts.push(buf.trim());

  let ctrl = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "mod" || lower === "cmd" || lower === "meta") {
      ctrl = true;
    } else if (lower === "alt" || lower === "option") {
      alt = true;
    } else if (lower === "shift") {
      shift = true;
    } else {
      const norm = normalizeMainKey(part);
      if (!norm) return null;
      key = norm;
    }
  }

  if (!key) return null;
  const out: string[] = [];
  if (ctrl) out.push("Ctrl");
  if (alt) out.push("Alt");
  if (shift) out.push("Shift");
  out.push(key);
  return out.join("+");
}

function keyFromKeyboardEvent(e: KeyboardEvent): string | null {
  const code = e.code || "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (CODE_TO_KEY[code]) return CODE_TO_KEY[code];
  return normalizeMainKey(e.key || "");
}

/**
 * Convert a live KeyboardEvent into a canonical shortcut combo string.
 * Returns null if only modifiers were pressed or key cannot be bound.
 */
export function eventToCombo(e: KeyboardEvent): string | null {
  const rawKey = (e.key || "").toLowerCase();
  if (MODIFIER_KEYS.has(rawKey)) return null;
  const mainKey = keyFromKeyboardEvent(e);
  if (!mainKey) return null;

  const out: string[] = [];
  if (e.ctrlKey || e.metaKey) out.push("Ctrl");
  if (e.altKey) out.push("Alt");
  if (e.shiftKey) out.push("Shift");
  out.push(mainKey);
  return out.join("+");
}

/**
 * Validate whether a recorded combo is safe to bind as a shortcut.
 * Prevents accidentally binding bare letter/digit keys (which would break typing).
 */
export function validateRecordedCombo(
  combo: string,
  allowSingleKey = false
): { ok: true; combo: string } | { ok: false; reason: string } {
  const norm = normalizeCombo(combo);
  if (norm === null || norm === "") {
    return { ok: false, reason: "请按下有效的快捷键组合" };
  }
  const parts = norm.split("+");
  const mainKey = parts[parts.length - 1];
  const hasCtrlOrAlt = parts.includes("Ctrl") || parts.includes("Alt");
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);

  if (mainKey === "Escape") {
    return { ok: false, reason: "Esc 保留用于关闭弹窗与取消操作" };
  }
  if (!hasCtrlOrAlt && !isFunctionKey && !allowSingleKey) {
    return { ok: false, reason: "请搭配 Ctrl 或 Alt 组合键（或使用 F1–F12 功能键）" };
  }
  return { ok: true, combo: norm };
}

export function getEffectiveShortcut(
  id: ShortcutId,
  overrides?: Record<string, string> | null
): string {
  const def = SHORTCUT_BY_ID[id];
  if (!def) return "";
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) {
    const raw = overrides[id];
    if (typeof raw === "string") {
      if (raw === "") return "";
      const norm = normalizeCombo(raw);
      return norm === null ? def.defaultCombo : norm;
    }
  }
  return def.defaultCombo;
}

export function isShortcutCustomized(
  id: ShortcutId,
  overrides?: Record<string, string> | null
): boolean {
  const def = SHORTCUT_BY_ID[id];
  if (!def) return false;
  return getEffectiveShortcut(id, overrides) !== def.defaultCombo;
}

export function countCustomizedShortcuts(
  overrides?: Record<string, string> | null
): number {
  if (!overrides) return 0;
  let count = 0;
  for (const def of SHORTCUT_CATALOG) {
    if (isShortcutCustomized(def.id, overrides)) count += 1;
  }
  return count;
}

const DISPLAY_TOKEN_MAP: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  "=": "+",
  Space: "Space",
};

/** Format a canonical combo into clean readable keycap text (e.g. `Ctrl + Shift + P`). */
export function formatComboDisplay(combo: string, compact = false): string {
  if (!combo) return "未绑定";
  const parts = combo.split("+").map((p) => DISPLAY_TOKEN_MAP[p] || p);
  return parts.join(compact ? "+" : " + ");
}

function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  if (a === "global" || b === "global") return true;
  return a === b;
}

export function findShortcutConflicts(
  id: ShortcutId,
  combo: string,
  overrides?: Record<string, string> | null
): ShortcutDef[] {
  const norm = normalizeCombo(combo);
  if (!norm) return [];
  const self = SHORTCUT_BY_ID[id];
  if (!self) return [];
  return SHORTCUT_CATALOG.filter((other) => {
    if (other.id === id) return false;
    if (!scopesOverlap(self.scope, other.scope)) return false;
    return getEffectiveShortcut(other.id, overrides) === norm;
  });
}

function matchesExactCombo(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const eventCombo = eventToCombo(e);
  if (!eventCombo) return false;
  return eventCombo === combo;
}

/**
 * Match a live KeyboardEvent against a catalog shortcut, honoring user overrides
 * and yielding automatically while the Settings shortcut recorder is active.
 */
export function matchesShortcut(
  e: KeyboardEvent,
  id: ShortcutId,
  overrides?: Record<string, string> | null
): boolean {
  if (recordingActive) return false;
  const effective = getEffectiveShortcut(id, overrides);
  if (!effective) return false;
  if (matchesExactCombo(e, effective)) return true;

  // Built-in ergonomic aliases only when keeping the default binding
  const def = SHORTCUT_BY_ID[id];
  if (def && effective === def.defaultCombo) {
    if (id === "global.zoomIn" && matchesExactCombo(e, "Ctrl+Shift+=")) return true;
    if (id === "studio.redo" && matchesExactCombo(e, "Ctrl+Y")) return true;
    if (id === "daily.deleteThread" && matchesExactCombo(e, "Ctrl+Shift+Delete")) return true;
  }
  return false;
}

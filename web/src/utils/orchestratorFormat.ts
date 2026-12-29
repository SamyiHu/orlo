export interface FlatModelChoice {
  value: string;
  label: string;
  group?: string;
  description?: string;
}

export interface FormattedModelDisplay {
  label: string;
  detail?: string;
  isDefault: boolean;
  isAutoFlash: boolean;
}

export interface FlatEffortChoice {
  value: string;
  label: string;
  group?: string;
  description?: string;
}

export interface EffortDisplayMeta {
  value: string;
  label: string;
  shortLabel: string;
  tone: "eff-default" | "eff-minimal" | "eff-low" | "eff-medium" | "eff-high" | "eff-xhigh";
  /** 0 = engine default, 1..5 = minimal..xhigh */
  level: 0 | 1 | 2 | 3 | 4 | 5;
  isDefault: boolean;
}

export interface EffortOptionItem {
  value: string;
  label: string;
  shortLabel: string;
  subtitle?: string;
  badge?: string;
  group?: string;
}

export interface StandardEffortDef {
  value: string;
  label: string;
  shortLabel: string;
  subtitle: string;
  tone: EffortDisplayMeta["tone"];
  level: EffortDisplayMeta["level"];
}

export const STANDARD_EFFORT_DEFS: readonly StandardEffortDef[] = [
  {
    value: "minimal",
    label: "极低 (Minimal)",
    shortLabel: "极低",
    subtitle: "极速响应，最少推理思考",
    tone: "eff-minimal",
    level: 1,
  },
  {
    value: "low",
    label: "低 (Low)",
    shortLabel: "低",
    subtitle: "轻量推理，低延迟高吞吐",
    tone: "eff-low",
    level: 2,
  },
  {
    value: "medium",
    label: "中 (Medium)",
    shortLabel: "中",
    subtitle: "平衡速度与推理质量",
    tone: "eff-medium",
    level: 3,
  },
  {
    value: "high",
    label: "高 (High)",
    shortLabel: "高",
    subtitle: "深度推理，适合规划与复杂实现",
    tone: "eff-high",
    level: 4,
  },
  {
    value: "xhigh",
    label: "极高 (XHigh)",
    shortLabel: "极高",
    subtitle: "极限推理深度，适合架构与疑难排查",
    tone: "eff-xhigh",
    level: 5,
  },
] as const;

const EFFORT_CONFIG_IDS = new Set([
  "reasoning_effort",
  "effort",
  "thinking_level",
  "thinking_budget",
  "thinking",
  "thought_level",
]);

export function isEffortConfigOption(opt: any): boolean {
  if (!opt || typeof opt !== "object") return false;
  const id = String(opt.id ?? "").trim().toLowerCase();
  const cat = String(opt.category ?? "").trim().toLowerCase();
  const hasChoices = Array.isArray(opt.options) && opt.options.length > 0;
  return hasChoices && (EFFORT_CONFIG_IDS.has(id) || cat === "thought_level" || EFFORT_CONFIG_IDS.has(cat));
}

export function formatRawModelId(raw?: string): { label: string; detail?: string } {
  const clean = (raw || "").trim();
  if (!clean) return { label: "" };
  if (clean.toLowerCase() === "auto:flash") {
    return { label: "自动 Flash", detail: "自动匹配该引擎极速 Flash 模型" };
  }
  if (clean.startsWith("[") && clean.endsWith("]")) {
    try {
      const parsed = JSON.parse(clean);
      if (Array.isArray(parsed)) {
        const parts = parsed.map((p) => String(p ?? "").trim()).filter(Boolean);
        if (parts.length >= 2) {
          return {
            label: parts[parts.length - 1],
            detail: parts.join(" / "),
          };
        }
        if (parts.length === 1) {
          return { label: parts[0] };
        }
      }
    } catch {
      // Keep original string if not valid JSON
    }
  }
  return { label: clean };
}

export function flattenModelOption(opt: any): {
  flat: FlatModelChoice[];
  labelCounts: Map<string, number>;
} {
  const rawEntries = Array.isArray(opt?.options) ? opt.options : [];
  const flat: FlatModelChoice[] = [];
  for (const entry of rawEntries) {
    if (entry && typeof entry === "object" && Array.isArray(entry.options)) {
      const groupName = String(entry.name || entry.group || "").trim();
      for (const sub of entry.options) {
        const val = String(sub?.value ?? "").trim();
        if (!val || /(^|[/:])custom_model_/i.test(val)) continue;
        const formatted = formatRawModelId(val);
        flat.push({
          value: val,
          label: String(sub?.name || sub?.label || formatted.label).trim(),
          group: groupName || undefined,
          description: typeof sub?.description === "string" ? sub.description.trim() : undefined,
        });
      }
    } else if (entry && typeof entry === "object") {
      const val = String(entry.value ?? "").trim();
      if (!val || /(^|[/:])custom_model_/i.test(val)) continue;
      const formatted = formatRawModelId(val);
      flat.push({
        value: val,
        label: String(entry.name || entry.label || formatted.label).trim(),
        description: typeof entry.description === "string" ? entry.description.trim() : undefined,
      });
    }
  }
  const labelCounts = new Map<string, number>();
  for (const it of flat) {
    labelCounts.set(it.label, (labelCounts.get(it.label) || 0) + 1);
  }
  return { flat, labelCounts };
}

export function resolveModelDisplay(rawModel: string | undefined, modelOpt: any): FormattedModelDisplay {
  const clean = (rawModel || "").trim();
  if (!clean) {
    return { label: "引擎默认", isDefault: true, isAutoFlash: false };
  }
  if (clean.toLowerCase() === "auto:flash") {
    return {
      label: "自动 Flash",
      detail: "自动匹配该引擎极速 Flash 模型",
      isDefault: false,
      isAutoFlash: true,
    };
  }
  const { flat, labelCounts } = flattenModelOption(modelOpt);
  const hit = flat.find((it) => it.value === clean);
  if (hit) {
    const isDup = (labelCounts.get(hit.label) || 0) > 1;
    const formattedRaw = formatRawModelId(clean);
    return {
      label: isDup && hit.group ? `${hit.label} (${hit.group})` : hit.label,
      detail: hit.group ? `${hit.group} / ${hit.label}` : formattedRaw.detail || clean,
      isDefault: false,
      isAutoFlash: false,
    };
  }
  const formatted = formatRawModelId(clean);
  return {
    label: formatted.label,
    detail: formatted.detail,
    isDefault: false,
    isAutoFlash: false,
  };
}

export function flattenEffortOption(opt: any): FlatEffortChoice[] {
  const rawEntries = Array.isArray(opt?.options) ? opt.options : [];
  const flat: FlatEffortChoice[] = [];
  for (const entry of rawEntries) {
    if (entry && typeof entry === "object" && Array.isArray(entry.options)) {
      const groupName = String(entry.name || entry.group || "").trim();
      for (const sub of entry.options) {
        const val = String(sub?.value ?? "").trim();
        if (!val) continue;
        flat.push({
          value: val,
          label: String(sub?.name || sub?.label || val).trim(),
          group: groupName || undefined,
          description: typeof sub?.description === "string" ? sub.description.trim() : undefined,
        });
      }
    } else if (entry && typeof entry === "object") {
      const val = String(entry.value ?? "").trim();
      if (!val) continue;
      flat.push({
        value: val,
        label: String(entry.name || entry.label || val).trim(),
        description: typeof entry.description === "string" ? entry.description.trim() : undefined,
      });
    }
  }
  return flat;
}

export function normalizeEffortValue(raw?: string): string {
  const clean = (raw || "").trim();
  if (!clean || clean.toLowerCase() === "default") return "";
  return clean;
}

function classifyEffortToken(rawLower: string): {
  shortLabel: string;
  zhLabel: string;
  tone: EffortDisplayMeta["tone"];
  level: EffortDisplayMeta["level"];
} | null {
  if (!rawLower || rawLower === "default") {
    return { shortLabel: "默认", zhLabel: "引擎默认", tone: "eff-default", level: 0 };
  }
  if (rawLower === "none" || rawLower === "off" || rawLower === "disabled" || rawLower === "0") {
    return { shortLabel: "关闭", zhLabel: "关闭思考", tone: "eff-minimal", level: 1 };
  }
  if (rawLower === "minimal" || rawLower === "min" || rawLower === "auto:minimal") {
    return { shortLabel: "极低", zhLabel: "极低", tone: "eff-minimal", level: 1 };
  }
  if (rawLower === "low" || rawLower === "fast") {
    return { shortLabel: "低", zhLabel: "低", tone: "eff-low", level: 2 };
  }
  if (
    rawLower === "medium" ||
    rawLower === "med" ||
    rawLower === "normal" ||
    rawLower === "balanced" ||
    rawLower === "standard"
  ) {
    return { shortLabel: "中", zhLabel: "中", tone: "eff-medium", level: 3 };
  }
  if (rawLower === "high" || rawLower === "deep") {
    return { shortLabel: "高", zhLabel: "高", tone: "eff-high", level: 4 };
  }
  if (
    rawLower === "xhigh" ||
    rawLower === "max" ||
    rawLower === "extra_high" ||
    rawLower === "very_high" ||
    rawLower === "highest" ||
    rawLower === "ultra"
  ) {
    return { shortLabel: "极高", zhLabel: "极高", tone: "eff-xhigh", level: 5 };
  }
  return null;
}

export function formatEffortMeta(rawEffort?: string, effortOpt?: any): EffortDisplayMeta {
  const norm = normalizeEffortValue(rawEffort);
  if (!norm) {
    return {
      value: "",
      label: "引擎默认",
      shortLabel: "默认",
      tone: "eff-default",
      level: 0,
      isDefault: true,
    };
  }
  const flat = flattenEffortOption(effortOpt);
  const hit = flat.find((it) => it.value.toLowerCase() === norm.toLowerCase());
  const cls =
    classifyEffortToken(norm.toLowerCase()) ||
    (hit ? classifyEffortToken(hit.label.toLowerCase()) : null);
  if (cls) {
    const nativeSuffix = hit?.label && hit.label.toLowerCase() !== cls.zhLabel.toLowerCase()
      ? ` (${hit.label})`
      : "";
    return {
      value: norm,
      label: `${cls.zhLabel}${nativeSuffix}`,
      shortLabel: cls.shortLabel,
      tone: cls.tone,
      level: cls.level,
      isDefault: false,
    };
  }
  const fallbackName = hit?.label || norm;
  return {
    value: norm,
    label: fallbackName,
    shortLabel: fallbackName.length > 8 ? `${fallbackName.slice(0, 7)}…` : fallbackName,
    tone: "eff-medium",
    level: 3,
    isDefault: false,
  };
}

export function buildEffortSelectOptions(
  effortOpt: any,
  currentEffort?: string,
  roleName?: string
): EffortOptionItem[] {
  const out: EffortOptionItem[] = [
    {
      value: "",
      label: "引擎默认",
      shortLabel: "默认",
      subtitle:
        roleName === "browser"
          ? "浏览器角色未指定时自动匹配最低思考强度"
          : "跟随目标引擎默认思考深度",
    },
  ];
  const nativeChoices = flattenEffortOption(effortOpt);
  const seen = new Set<string>([""]);

  if (nativeChoices.length > 0) {
    for (const item of nativeChoices) {
      const valLower = item.value.toLowerCase();
      if (valLower === "default") continue;
      if (seen.has(valLower)) continue;
      seen.add(valLower);
      const cls =
        classifyEffortToken(valLower) || classifyEffortToken(item.label.toLowerCase());
      const niceLabel = cls
        ? item.label.toLowerCase() === cls.zhLabel.toLowerCase()
          ? cls.zhLabel
          : `${cls.zhLabel} (${item.label})`
        : item.label;
      out.push({
        value: item.value,
        label: niceLabel,
        shortLabel: cls ? cls.shortLabel : item.label,
        subtitle: item.description || (item.value !== item.label ? `引擎原生值：${item.value}` : "引擎原生思考档位"),
        badge: "原生",
        group: item.group,
      });
    }
  } else {
    for (const def of STANDARD_EFFORT_DEFS) {
      seen.add(def.value);
      out.push({
        value: def.value,
        label: def.label,
        shortLabel: def.shortLabel,
        subtitle: def.subtitle,
      });
    }
  }

  const normCur = normalizeEffortValue(currentEffort);
  if (normCur && !seen.has(normCur.toLowerCase())) {
    const meta = formatEffortMeta(normCur, effortOpt);
    out.push({
      value: normCur,
      label: meta.label,
      shortLabel: meta.shortLabel,
      subtitle: "已保存配置（跨引擎时自动映射到最接近档位）",
    });
  }
  return out;
}

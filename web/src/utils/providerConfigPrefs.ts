import type { ConfigOptionGroup, ConfigOptionItem, ConfigOptionValue } from "../components/AgentComposer";

export const PROVIDER_CONFIG_OPTIONS_CACHE_KEY = "wf_provider_config_options_v1";
export const HOME_PROVIDER_CONFIG_SELECTIONS_KEY = "wf_home_provider_configs_v1";

function isOptionGroup(item: ConfigOptionValue | ConfigOptionGroup): item is ConfigOptionGroup {
  return Boolean(item && typeof item === "object" && "options" in item && Array.isArray((item as ConfigOptionGroup).options));
}

export function extractValidConfigValues(opt: ConfigOptionItem): Set<string> {
  const out = new Set<string>();
  if (!opt || !Array.isArray(opt.options)) return out;
  for (const entry of opt.options) {
    if (!entry || typeof entry !== "object") continue;
    if (isOptionGroup(entry)) {
      for (const child of entry.options || []) {
        if (child && typeof child.value === "string" && child.value.trim()) {
          out.add(child.value);
        }
      }
    } else if (typeof entry.value === "string" && entry.value.trim()) {
      out.add(entry.value);
    }
  }
  return out;
}

/**
 * Overlays saved per-provider pre-selections (`model`, `reasoning_effort`, `mode`, etc.)
 * onto a provider's live/cached `configOptions` array. Stale/retired values that no longer
 * exist in an option's choices are ignored safely so the backend default remains intact.
 */
export function applyProviderConfigSelections(
  options: ConfigOptionItem[],
  selections?: Record<string, string> | null
): ConfigOptionItem[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  if (!selections || typeof selections !== "object") return options;
  return options.map((opt) => {
    const desired = typeof selections[opt.id] === "string" ? selections[opt.id].trim() : "";
    if (!desired) return opt;
    const validValues = extractValidConfigValues(opt);
    if (validValues.size > 0 && !validValues.has(desired)) {
      return opt;
    }
    if (opt.currentValue === desired) return opt;
    return { ...opt, currentValue: desired };
  });
}

/**
 * Builds the `config_overrides` map to send on `POST /api/threads` so Turn 1 executes
 * immediately with the user's pre-selected model, reasoning effort, and mode.
 */
export function buildConfigOverridesForCreate(
  options: ConfigOptionItem[],
  selections?: Record<string, string> | null
): Record<string, string> | undefined {
  if (!selections || typeof selections !== "object") return undefined;
  const out: Record<string, string> = {};
  if (Array.isArray(options) && options.length > 0) {
    for (const opt of options) {
      const desired = typeof selections[opt.id] === "string" ? selections[opt.id].trim() : "";
      if (!desired) continue;
      const validValues = extractValidConfigValues(opt);
      if (validValues.size > 0 && !validValues.has(desired)) continue;
      out[opt.id] = desired;
    }
  } else {
    for (const [k, v] of Object.entries(selections)) {
      const ck = typeof k === "string" ? k.trim() : "";
      const cv = typeof v === "string" ? v.trim() : "";
      if (ck && cv) out[ck] = cv;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadProviderConfigCache(): Record<string, ConfigOptionItem[]> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(PROVIDER_CONFIG_OPTIONS_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ConfigOptionItem[]> = {};
    for (const [pid, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof pid === "string" && pid.trim() && Array.isArray(list) && list.length > 0) {
        out[pid.trim()] = list as ConfigOptionItem[];
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function extractActiveModelValue(options: ConfigOptionItem[] | null | undefined): string {
  if (!Array.isArray(options)) return "";
  const modelOpt = options.find(
    (o) =>
      o &&
      (String(o.category || "").toLowerCase() === "model" ||
        String(o.id || "").toLowerCase() === "model")
  );
  return typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue.trim() : "";
}

export function loadProviderConfigCacheForModel(
  providerId: string | null | undefined,
  modelId?: string | null
): ConfigOptionItem[] {
  const pid = (providerId || "").trim();
  if (!pid) return [];
  const cache = loadProviderConfigCache();
  const mid = (modelId || "").trim();
  if (mid) {
    const scoped = cache[`${pid}::model::${mid}`];
    if (Array.isArray(scoped) && scoped.length > 0) return scoped;
  }
  return cache[pid] || [];
}

export function cacheProviderConfigOptions(
  providerId: string | null | undefined,
  options: ConfigOptionItem[] | null | undefined,
  modelId?: string | null
): Record<string, ConfigOptionItem[]> {
  const pid = (providerId || "").trim();
  const current = loadProviderConfigCache();
  if (!pid || !Array.isArray(options) || options.length === 0) {
    return current;
  }
  const activeModel = extractActiveModelValue(options) || (modelId || "").trim();
  const next: Record<string, ConfigOptionItem[]> = { ...current, [pid]: options };
  if (activeModel) {
    next[`${pid}::model::${activeModel}`] = options;
  }
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(PROVIDER_CONFIG_OPTIONS_CACHE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function loadProviderConfigSelections(): Record<string, Record<string, string>> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(HOME_PROVIDER_CONFIG_SELECTIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [pid, map] of Object.entries(parsed as Record<string, unknown>)) {
      if (!pid.trim() || !map || typeof map !== "object" || Array.isArray(map)) continue;
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
          cleaned[k.trim()] = v.trim();
        }
      }
      if (Object.keys(cleaned).length > 0) {
        out[pid.trim()] = cleaned;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveProviderConfigSelection(
  providerId: string | null | undefined,
  configId: string,
  value: string
): Record<string, string> {
  const pid = (providerId || "").trim();
  const cid = (configId || "").trim();
  const val = (value || "").trim();
  const all = loadProviderConfigSelections();
  if (!pid || !cid) return all[pid] || {};
  const nextForPid = { ...(all[pid] || {}) };
  if (val) {
    nextForPid[cid] = val;
  } else {
    delete nextForPid[cid];
  }
  const nextAll = { ...all, [pid]: nextForPid };
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(HOME_PROVIDER_CONFIG_SELECTIONS_KEY, JSON.stringify(nextAll));
    }
  } catch {
    // ignore storage quota errors
  }
  return nextForPid;
}

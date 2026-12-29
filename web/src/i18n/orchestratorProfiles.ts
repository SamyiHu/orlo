import type { ResolvedLocale } from "./types";

interface ProfileLocaleEntry {
  zhName: string;
  enName: string;
  zhDesc: string;
  enDesc: string;
  knownDefaultNames: string[];
  knownDefaultDescs: string[];
}

const BUILTIN_PROFILES: Record<string, ProfileLocaleEntry> = {
  single: {
    zhName: "单引擎直连",
    enName: "Single Engine",
    zhDesc: "由当前选中的引擎直接处理，不拆分委派。",
    enDesc: "Handled directly by the currently selected engine without delegation.",
    knownDefaultNames: ["单引擎直连", "Single Engine", "Single Provider (Direct)"],
    knownDefaultDescs: [
      "由当前选中的引擎直接处理，不拆分委派。",
      "Handled directly by the currently selected engine without delegation.",
      "Direct single-provider execution without multi-ACP delegation.",
    ],
  },
  lead_worker_agy_dsh: {
    zhName: "主从委派（AGY 规划 + DSH 执行）",
    enName: "Lead + Worker (AGY Plan + DSH Exec)",
    zhDesc: "AGY 负责规划与验收，代码检索、实现与文档交给 DSH。",
    enDesc: "AGY handles planning and verification; DSH handles code search, implementation, and docs.",
    knownDefaultNames: [
      "主从委派（AGY 规划 + DSH 执行）",
      "Lead + Worker (AGY Plan + DSH Exec)",
      "Lead + Worker",
    ],
    knownDefaultDescs: [
      "AGY 负责规划与验收，代码检索、实现与文档交给 DSH。",
      "AGY handles planning and verification; DSH handles code search, implementation, and docs.",
      "Lead orchestrator plans and verifies while worker ACPs execute implementation and research.",
    ],
  },
  builder_reviewer: {
    zhName: "写审分离（DSH 编码 + AGY 只读审阅）",
    enName: "Builder + Reviewer (DSH Code + AGY Review)",
    zhDesc: "DSH 编写代码后，交由 AGY 以只读模式复查改动。",
    enDesc: "DSH writes code changes, then AGY reviews diffs in read-only triage mode.",
    knownDefaultNames: [
      "写审分离（DSH 编码 + AGY 只读审阅）",
      "Builder + Reviewer (DSH Code + AGY Review)",
      "Builder + Reviewer",
    ],
    knownDefaultDescs: [
      "DSH 编写代码后，交由 AGY 以只读模式复查改动。",
      "DSH writes code changes, then AGY reviews diffs in read-only triage mode.",
      "Separate writer and read-only reviewer ACP engines with automated diff review.",
    ],
  },
  role_router_multi: {
    zhName: "多角色路由（AGY / DSH / OpenCode 协同）",
    enName: "Role Router (AGY / DSH / OpenCode)",
    zhDesc: "按任务类型将规划、编码、检索和审阅分配给不同引擎。",
    enDesc: "Routes planning, coding, research, and review to specialized engines by role.",
    knownDefaultNames: [
      "多角色路由（AGY / DSH / OpenCode 协同）",
      "Role Router (AGY / DSH / OpenCode)",
      "Role Router",
    ],
    knownDefaultDescs: [
      "按任务类型将规划、编码、检索和审阅分配给不同引擎。",
      "Routes planning, coding, research, and review to specialized engines by role.",
      "Route planner, coder, researcher, and reviewer roles to distinct local ACP providers.",
    ],
  },
  heterogeneous_swarm_agy_dsh: {
    zhName: "异构蜂群（AGY 统筹验收 + DSH 并行施工）",
    enName: "Swarm Board (AGY Lead + Parallel Workers)",
    zhDesc: "AGY 负责统筹规划与独立只读验证，DSH 并行多模块施工；成员通过共享留言板 @mention 休眠唤醒协作，写角色自动隔离 Worktree。",
    enDesc: "AGY coordinates and verifies while workers build in parallel via shared @mention SwarmBoard with isolated Git worktrees.",
    knownDefaultNames: [
      "异构蜂群（AGY 统筹验收 + DSH 并行施工）",
      "Swarm Board (AGY Lead + Parallel Workers)",
      "Heterogeneous Swarm Board",
    ],
    knownDefaultDescs: [
      "AGY 负责统筹规划与独立只读验证，DSH 并行多模块施工；成员通过共享留言板 @mention 休眠唤醒协作，写角色自动隔离 Worktree。",
      "AGY coordinates and verifies while workers build in parallel via shared @mention SwarmBoard with isolated Git worktrees.",
      "Heterogeneous swarm board with isolated worktrees and shared @mention wake-up coordination.",
    ],
  },
};

export const BUILTIN_ORCHESTRATOR_PROFILE_IDS = Object.keys(BUILTIN_PROFILES) as readonly string[];

function matchesKnownDefault(val: string | undefined | null, candidates: string[]): boolean {
  const clean = (val || "").trim();
  if (!clean) return true;
  return candidates.some((c) => c.trim().toLowerCase() === clean.toLowerCase());
}

/**
 * Localizes built-in orchestration profile names and descriptions for `zh-CN` / `en-US`
 * ONLY when the profile uses an unmodified built-in default, preserving any user edits.
 */
export function localizeOrchestratorProfile<
  T extends { id: string; name: string; description?: string },
>(profile: T, locale: ResolvedLocale): { name: string; description: string } {
  const entry = BUILTIN_PROFILES[profile.id];
  if (!entry) {
    return {
      name: profile.name || profile.id,
      description: profile.description || "",
    };
  }
  const isEn = locale === "en-US";
  const name = matchesKnownDefault(profile.name, entry.knownDefaultNames)
    ? isEn
      ? entry.enName
      : entry.zhName
    : profile.name;
  const description = matchesKnownDefault(profile.description, entry.knownDefaultDescs)
    ? isEn
      ? entry.enDesc
      : entry.zhDesc
    : profile.description || "";
  return { name, description };
}

import React from "react";
import {
  Bot,
  Compass,
  Cpu,
  Crown,
  Flame,
  FlaskConical,
  GitFork,
  Hexagon,
  Layers,
  Network,
  Radar,
  Rocket,
  ShieldCheck,
  Sparkles,
  Terminal,
  Workflow,
  Wrench,
  Zap,
} from "lucide-react";

export type OrchestratorIconKey =
  | "hexagon"
  | "cpu"
  | "git-fork"
  | "shield-check"
  | "network"
  | "sparkles"
  | "bot"
  | "layers"
  | "workflow"
  | "radar"
  | "rocket"
  | "compass"
  | "wrench"
  | "flask-conical"
  | "terminal"
  | "flame"
  | "crown"
  | "zap";

export interface OrchestratorIconOption {
  id: OrchestratorIconKey;
  label: string;
  Icon: React.FC<{ size?: number; className?: string; style?: React.CSSProperties }>;
}

export const ORCHESTRATOR_ICON_OPTIONS: OrchestratorIconOption[] = [
  { id: "hexagon", label: "蜂巢", Icon: Hexagon },
  { id: "cpu", label: "单核引擎", Icon: Cpu },
  { id: "git-fork", label: "主从分叉", Icon: GitFork },
  { id: "shield-check", label: "审阅守护", Icon: ShieldCheck },
  { id: "network", label: "路由网络", Icon: Network },
  { id: "sparkles", label: "智能协同", Icon: Sparkles },
  { id: "bot", label: "自治蜂群", Icon: Bot },
  { id: "layers", label: "分层编排", Icon: Layers },
  { id: "workflow", label: "流水线", Icon: Workflow },
  { id: "radar", label: "勘察雷达", Icon: Radar },
  { id: "rocket", label: "并行冲刺", Icon: Rocket },
  { id: "compass", label: "架构导航", Icon: Compass },
  { id: "wrench", label: "工程施工", Icon: Wrench },
  { id: "flask-conical", label: "实验验证", Icon: FlaskConical },
  { id: "terminal", label: "终端执行", Icon: Terminal },
  { id: "flame", label: "高能突击", Icon: Flame },
  { id: "crown", label: "统筹总控", Icon: Crown },
  { id: "zap", label: "极速直连", Icon: Zap },
];

const ICON_MAP = new Map<string, OrchestratorIconOption["Icon"]>(
  ORCHESTRATOR_ICON_OPTIONS.map((opt) => [opt.id, opt.Icon])
);

export const DEFAULT_MODE_ICON: Record<string, OrchestratorIconKey> = {
  single: "cpu",
  lead_worker: "git-fork",
  builder_reviewer: "shield-check",
  role_router: "network",
  swarm_board: "hexagon",
};

export interface OrchestratorModeMeta {
  label: string;
  shortDesc: string;
  tone: string;
  defaultIcon: OrchestratorIconKey;
}

export const ORCHESTRATOR_MODE_META: Record<string, OrchestratorModeMeta> = {
  single: {
    label: "单引擎",
    shortDesc: "单 ACP 引擎直连执行，零委派开销",
    tone: "tone-slate",
    defaultIcon: "cpu",
  },
  lead_worker: {
    label: "主从委派",
    shortDesc: "主控统筹拆解，子任务并发委派执行",
    tone: "tone-blue",
    defaultIcon: "git-fork",
  },
  builder_reviewer: {
    label: "写审分离",
    shortDesc: "可写编码与只读审阅闭环互检",
    tone: "tone-violet",
    defaultIcon: "shield-check",
  },
  role_router: {
    label: "多角色路由",
    shortDesc: "按任务角色自动路由至专长引擎",
    tone: "tone-emerald",
    defaultIcon: "network",
  },
  swarm_board: {
    label: "异构蜂群协作",
    shortDesc: "共享留言板 + @mention 休眠唤醒 + Worktree 隔离",
    tone: "tone-cyan",
    defaultIcon: "hexagon",
  },
};

export function getOrchestratorModeMeta(mode?: string): OrchestratorModeMeta {
  const key = (mode || "").trim().toLowerCase();
  return (
    ORCHESTRATOR_MODE_META[key] || {
      label: mode || "自定义编排",
      shortDesc: "自定义多 ACP 协同模式",
      tone: "tone-slate",
      defaultIcon: "git-fork",
    }
  );
}

export function resolveOrchestratorIconKey(icon?: string | null, mode?: string): OrchestratorIconKey {
  const clean = (icon || "").trim().toLowerCase();
  if (clean && ICON_MAP.has(clean)) {
    return clean as OrchestratorIconKey;
  }
  const modeKey = (mode || "").trim().toLowerCase();
  return DEFAULT_MODE_ICON[modeKey] || "git-fork";
}

export const OrchestratorProfileIcon: React.FC<{
  icon?: string | null;
  mode?: string;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}> = ({ icon, mode, size = 14, className, style }) => {
  const raw = String(icon || "").trim();
  if (raw.startsWith("data:image/")) {
    return (
      <img
        src={raw}
        alt=""
        width={size}
        height={size}
        className={className}
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(3, Math.round(size * 0.24)),
          objectFit: "cover",
          display: "block",
          flexShrink: 0,
          ...style,
        }}
      />
    );
  }
  const key = resolveOrchestratorIconKey(icon, mode);
  const IconComp = ICON_MAP.get(key) || GitFork;
  return <IconComp size={size} className={className} style={style} aria-hidden="true" />;
};

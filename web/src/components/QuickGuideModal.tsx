import React, { useEffect } from "react";
import { createPortal } from "react-dom";
import {
  Blocks,
  Bot,
  HelpCircle,
  Inbox,
  MessageSquare,
  ShieldCheck,
  Workflow,
  X,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useWorkbenchStore } from "../stores/workbenchStore";

export const QuickGuideModal: React.FC = () => {
  const open = useWorkbenchStore((s) => s.guideOpen);
  const setOpen = useWorkbenchStore((s) => s.setGuideOpen);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const jump = (tab: "threads" | "studio" | "inbox" | "bots" | "plugins") => {
    setActiveTab(tab);
    if (tab === "threads") startNewThreadDraft();
    setOpen(false);
  };

  return createPortal(
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="modal-card ade-guide-modal" role="dialog" aria-modal="true" aria-label="Orlo 快速上手指南" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <HelpCircle size={16} style={{ color: "var(--accent)" }} />
            <span>Orlo 快速上手指南</span>
          </div>
          <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => setOpen(false)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <p className="ade-guide-intro">
            这里既是你的本地 <strong>AI 编程/工程对话工作台</strong>（类似 Codex / Antigravity / T3 Code），也是你的{" "}
            <strong>确定性工作流与硬件插件编排台</strong>。所有数据与执行都在本机完成。
          </p>

          <div className="ade-guide-grid">
            <div className="ade-guide-card">
              <div className="ade-guide-card-head">
                <MessageSquare size={15} style={{ color: "var(--accent)" }} />
                <span>1. 日常会话（主界面）</span>
              </div>
              <p>
                平时干活直接在这里发指令：选择项目目录、按需勾选 <code>独立 Worktree</code> 隔离分支，直连本机{" "}
                <code>agy-acp</code> / <code>dsh-acp</code>。右侧抽屉随时看 Git Diff、跑快捷命令或触发工作流。
              </p>
              <button type="button" className="btn btn-xs btn-secondary" onClick={() => jump("threads")}>
                进入日常会话
              </button>
            </div>

            <div className="ade-guide-card">
              <div className="ade-guide-card-head">
                <Workflow size={15} style={{ color: "var(--violet)" }} />
                <span>2. 工作流画布（固定流水线）</span>
              </div>
              <p>
                把高频重复流程固化为可视化流程：确定性脚本零 LLM 运行，关键环节挂 AI 节点与人工确认门；AI 副驾可用自然语言协助改图。
              </p>
              <button type="button" className="btn btn-xs" onClick={() => jump("studio")}>
                打开工作流画布
              </button>
            </div>

            <div className="ade-guide-card">
              <div className="ade-guide-card-head">
                <Inbox size={15} style={{ color: "var(--amber)" }} />
                <span>3. 待办审批（L2 安全门禁）</span>
              </div>
              <p>
                高风险操作（如烧录、串口写入、L2 确认门、Agent 写敏感路径、知识库进化提案）都会停在这里等你点「批准 / 拒绝」，AI
                无法绕过。
              </p>
              <button type="button" className="btn btn-xs" onClick={() => jump("inbox")}>
                查看待办审批
              </button>
            </div>

            <div className="ade-guide-card">
              <div className="ade-guide-card-head">
                <Bot size={15} style={{ color: "var(--emerald)" }} />
                <span>4. 自动化与引擎插件</span>
              </div>
              <p>
                <strong>自动化</strong> 支持定时任务与目录文件监听自动触发流程；
                <strong>引擎与插件</strong> 可一键测试各 ACP 引擎连通性，并查看本地硬件与工具插件状态。
              </p>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="btn btn-xs" onClick={() => jump("bots")}>
                  自动化
                </button>
                <button type="button" className="btn btn-xs" onClick={() => jump("plugins")}>
                  <Blocks size={11} />
                  <span>引擎与插件</span>
                </button>
              </div>
            </div>
          </div>

          <div className="ade-guide-tip">
            <ShieldCheck size={14} style={{ color: "var(--emerald)", flexShrink: 0 }} />
            <span>
              <strong>权限说明：</strong>日常会话默认权限策略可在「设置与日志」中调整（安全只读 / 编辑放行 / 全部询问）；写敏感路径与高风险操作仍会弹出交互式授权卡片。
            </span>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-primary" onClick={() => setOpen(false)}>
            知道了，开始使用
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

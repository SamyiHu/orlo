import type { GraphIR, InputFieldDef, PortDef, PortType } from "../../types";

export const PORT_TYPES: Array<{ value: PortType; label: string }> = [
  { value: "string", label: "文本 (string)" },
  { value: "file_path", label: "文件 (file_path)" },
  { value: "dir_path", label: "目录 (dir_path)" },
  { value: "number", label: "数字 (number)" },
  { value: "boolean", label: "布尔 (boolean)" },
  { value: "json", label: "JSON 对象" },
  { value: "report_ref", label: "报告文件" },
  { value: "artifact_ref", label: "产物文件" },
];

export type VariableTone = "input" | "node" | "item" | "workspace";

export interface VariableCatalogItem {
  expr: string;
  group: string;
  sourceLabel: string;
  fieldLabel: string;
  fieldKey: string;
  typeLabel?: string;
  tone: VariableTone;
}

export function buildTemplateSuggestions(
  activeGraph: GraphIR | null,
  selectedNodeId: string | null
): Array<{ label: string; expr: string }> {
  return buildVariableCatalog(activeGraph, selectedNodeId).map((item) => ({
    label: `${item.sourceLabel} · ${item.fieldLabel}`,
    expr: item.expr,
  }));
}

export function buildVariableCatalog(
  activeGraph: GraphIR | null,
  selectedNodeId: string | null,
  opts?: { includeLoopItem?: boolean }
): VariableCatalogItem[] {
  if (!activeGraph) return [];
  const list: VariableCatalogItem[] = [];

  if (opts?.includeLoopItem) {
    list.push(
      {
        expr: "{{item.name}}",
        group: "当前子任务 (Loop Item)",
        sourceLabel: "当前子任务",
        fieldLabel: "name（名称）",
        fieldKey: "name",
        typeLabel: "文本",
        tone: "item",
      },
      {
        expr: "{{item.chapter}}",
        group: "当前子任务 (Loop Item)",
        sourceLabel: "当前子任务",
        fieldLabel: "chapter（章节）",
        fieldKey: "chapter",
        typeLabel: "文本",
        tone: "item",
      },
      {
        expr: "{{item.id}}",
        group: "当前子任务 (Loop Item)",
        sourceLabel: "当前子任务",
        fieldLabel: "id（编号）",
        fieldKey: "id",
        typeLabel: "文本",
        tone: "item",
      },
      {
        expr: "{{item}}",
        group: "当前子任务 (Loop Item)",
        sourceLabel: "当前子任务",
        fieldLabel: "完整对象",
        fieldKey: "*",
        typeLabel: "JSON",
        tone: "item",
      }
    );
  }

  for (const n of activeGraph.nodes) {
    if (n.id === selectedNodeId) continue;
    if (n.kind === "input") {
      const fields = (n.config?.fields || []) as InputFieldDef[];
      const srcLabel = n.name ? "前置输入" : "前置输入";
      for (const f of fields) {
        if (!f.key) continue;
        list.push({
          expr: `{{input.${f.key}}}`,
          group: "前置输入参数",
          sourceLabel: srcLabel,
          fieldLabel: f.label || f.key,
          fieldKey: f.key,
          typeLabel: f.type,
          tone: "input",
        });
      }
      // Include input node outputs not listed in config.fields
      for (const out of n.outputs || []) {
        if (fields.some((f) => f.key === out.key)) continue;
        list.push({
          expr: `{{input.${out.key}}}`,
          group: "前置输入参数",
          sourceLabel: srcLabel,
          fieldLabel: out.label || out.key,
          fieldKey: out.key,
          typeLabel: out.type,
          tone: "input",
        });
      }
    } else {
      const srcName = n.name || n.id;
      for (const out of n.outputs || []) {
        list.push({
          expr: `{{nodes.${n.id}.outputs.${out.key}}}`,
          group: srcName,
          sourceLabel: srcName,
          fieldLabel: out.label || out.key,
          fieldKey: out.key,
          typeLabel: out.type,
          tone: "node",
        });
      }
    }
  }

  list.push({
    expr: "{{workspace.dir}}",
    group: "运行环境",
    sourceLabel: "运行环境",
    fieldLabel: "工作区目录",
    fieldKey: "workspace.dir",
    typeLabel: "目录",
    tone: "workspace",
  });

  return list;
}

export function resolveVariableExpr(
  raw: string,
  catalog: VariableCatalogItem[],
  activeGraph?: GraphIR | null
): { sourceLabel: string; fieldLabel: string; tone: VariableTone; expr: string } | null {
  const trimmed = raw.trim();
  const exact = trimmed.match(/^\{\{\s*([a-zA-Z0-9_.*-]+)\s*\}\}$/);
  if (!exact) return null;
  const canonical = `{{${exact[1]}}}`;
  const found = catalog.find((c) => c.expr === canonical);
  if (found) {
    return {
      sourceLabel: found.sourceLabel,
      fieldLabel: found.fieldLabel,
      tone: found.tone,
      expr: canonical,
    };
  }
  const path = exact[1];
  if (path === "workspace.dir") {
    return { sourceLabel: "运行环境", fieldLabel: "工作区目录", tone: "workspace", expr: canonical };
  }
  if (path.startsWith("input.")) {
    const key = path.slice(6);
    return { sourceLabel: "前置输入", fieldLabel: key, tone: "input", expr: canonical };
  }
  if (path.startsWith("params.")) {
    const key = path.slice(7);
    return { sourceLabel: "运行参数", fieldLabel: key, tone: "input", expr: canonical };
  }
  if (path === "item" || path.startsWith("item.")) {
    const key = path === "item" ? "完整对象" : path.slice(5);
    return { sourceLabel: "当前子任务", fieldLabel: key, tone: "item", expr: canonical };
  }
  const nodeMatch = path.match(/^nodes\.([^.]+)\.outputs?\.(.+)$/);
  if (nodeMatch) {
    const [, nid, okey] = nodeMatch;
    const node = activeGraph?.nodes.find((n) => n.id === nid);
    const out = node?.outputs?.find((o) => o.key === okey);
    return {
      sourceLabel: node?.name || nid,
      fieldLabel: out?.label || okey,
      tone: "node",
      expr: canonical,
    };
  }
  return { sourceLabel: "引用", fieldLabel: path, tone: "workspace", expr: canonical };
}

export function friendlyBindingLabel(key: string, inputPorts?: PortDef[]): string {
  const port = inputPorts?.find((p) => p.key === key);
  if (port?.label) return port.label;
  const common: Record<string, string> = {
    target_name: "目标名称",
    repo_path: "目标仓库路径",
    base_ref: "基准 Git Ref",
    tasks: "任务列表",
    topic: "调研主题",
    summary: "摘要",
    report_path: "报告路径",
    draft_markdown: "Markdown 初稿",
    final_title: "最终标题",
    preview_html_path: "预览稿路径",
    preflight_passed: "预检结果",
    work_dir: "输出目录",
    diff_report: "核验报告",
    swarm_report: "并行汇总",
    quick_mode: "快速模式",
    simulate_script_error: "模拟自愈开关",
  };
  return common[key] || key;
}

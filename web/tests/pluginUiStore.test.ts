import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyEmbeddedBrowserHostEvent,
  computeRequestedSplitWidth,
  findEmbeddedBrowserPlugin,
  isPluginHeaderCapable,
  isPluginSplitPaneCapable,
  resolveBubbleEnabled,
  resolveDockVisible,
  resolveHeaderVisible,
  resolveInitialPluginSplitWidth,
  resolvePluginDockAction,
  resolvePluginHeaderAction,
  resolvePluginShortLabel,
  resolveSplitPaneEnabled,
  usePluginUiStore,
} from "../src/stores/pluginUiStore.ts";
import { useWorkbenchStore } from "../src/stores/workbenchStore.ts";
import type {
  EmbeddedWebviewState,
  NativeHostFitResult,
  NativeWindowDockStatus,
  PluginInfo,
} from "../src/types.ts";

function makePlugin(overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    tool_id: "sample-plugin",
    label: "Sample Plugin",
    status: "ONLINE",
    enabled: true,
    ui: {
      surface: ["header", "split_pane", "dock", "floating"],
      renderer: "client_js",
      header_enabled: true,
      header_icon: "globe",
      header_label: "Sample Header",
      header_order: 10,
      header_action: "split_pane",
      split_pane_enabled: true,
      split_pane_title: "Sample Split",
      split_pane_default_width: 540,
      dock_enabled: true,
      dock_label: "示例",
      dock_action: "split_pane",
      bubble_enabled: false,
    },
    ...overrides,
  };
}

describe("pluginUiStore declarative surface resolvers", () => {
  it("detects header & split_pane capability and strictly gates disabled/builtin plugins", () => {
    const enabledPlugin = makePlugin();
    assert.equal(isPluginHeaderCapable(enabledPlugin), true);
    assert.equal(resolveHeaderVisible(enabledPlugin, {}), true);
    assert.equal(resolveHeaderVisible(enabledPlugin, { "sample-plugin": false }), false);
    assert.equal(isPluginSplitPaneCapable(enabledPlugin), true);
    assert.equal(resolveSplitPaneEnabled(enabledPlugin), true);

    // CRITICAL: disabled plugin MUST NOT resolve visible/enabled even with persisted overrides=true
    const disabledPlugin = makePlugin({ enabled: false });
    assert.equal(isPluginHeaderCapable(disabledPlugin), true);
    assert.equal(resolveHeaderVisible(disabledPlugin, { "sample-plugin": true }), false);
    assert.equal(resolveSplitPaneEnabled(disabledPlugin), false);
    assert.equal(resolveDockVisible(disabledPlugin, { "sample-plugin": true }), false);
    assert.equal(resolveBubbleEnabled(disabledPlugin, { "sample-plugin": true }), false);

    // Reserved & builtin plugins are always blocked
    const runtimePlugin = makePlugin({ tool_id: "orlo-runtime" });
    assert.equal(isPluginHeaderCapable(runtimePlugin), false);
    assert.equal(resolveHeaderVisible(runtimePlugin, { "orlo-runtime": true }), false);
    assert.equal(isPluginSplitPaneCapable(runtimePlugin), false);
    assert.equal(resolveSplitPaneEnabled(runtimePlugin), false);

    const builtinPlugin = makePlugin({ tool_id: "builtin-x", builtin: true });
    assert.equal(isPluginHeaderCapable(builtinPlugin), false);
    assert.equal(resolveHeaderVisible(builtinPlugin, { "builtin-x": true }), false);
    assert.equal(resolveSplitPaneEnabled(builtinPlugin), false);
  });

  it("respects explicit header_enabled/split_pane_enabled=false while honoring headerVisible overrides", () => {
    const optInPlugin = makePlugin({
      tool_id: "opt-in",
      ui: {
        surface: ["header", "split_pane", "dock"],
        header_enabled: false,
        split_pane_enabled: false,
      },
    });
    assert.equal(isPluginHeaderCapable(optInPlugin), true);
    assert.equal(resolveHeaderVisible(optInPlugin, {}), false);
    assert.equal(resolveHeaderVisible(optInPlugin, { "opt-in": true }), true);
    assert.equal(isPluginSplitPaneCapable(optInPlugin), true);
    assert.equal(resolveSplitPaneEnabled(optInPlugin), false);
  });

  it("resolves header_action, dock_action, and dock_label declaratively with sensible fallbacks", () => {
    const explicit = makePlugin();
    assert.equal(resolvePluginHeaderAction(explicit), "split_pane");
    assert.equal(resolvePluginDockAction(explicit), "split_pane");
    assert.equal(resolvePluginShortLabel(explicit), "示例");

    const workbenchOnly = makePlugin({
      tool_id: "wb-tool",
      label: "Workbench Tool Name Longer Than Ten",
      ui: {
        surface: ["header", "workbench"],
        workbench_enabled: true,
      },
    });
    assert.equal(resolvePluginHeaderAction(workbenchOnly), "workbench");
    assert.equal(resolvePluginDockAction(workbenchOnly), "popover");
    assert.equal(resolvePluginShortLabel(workbenchOnly), "Workbench …");

    const dockOnly = makePlugin({
      tool_id: "dock-tool",
      label: "DockTool",
      ui: {
        surface: ["header", "dock"],
      },
    });
    assert.equal(resolvePluginHeaderAction(dockOnly), "popover");
    assert.equal(resolvePluginShortLabel(dockOnly), "DockTool");

    const floatOnly = makePlugin({
      tool_id: "float-tool",
      ui: {
        surface: ["header", "floating"],
        dock_action: "floating",
      },
    });
    assert.equal(resolvePluginHeaderAction(floatOnly), "floating");
    assert.equal(resolvePluginDockAction(floatOnly), "floating");
  });

  it("manages open/toggle/close split-pane state, badges, and headerVisible cleanly in Zustand store", () => {
    const store = usePluginUiStore.getState();
    store.closePluginSplitPane();
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, null);
    assert.equal(usePluginUiStore.getState().splitPluginLaunchParams, null);

    store.openPluginSplitPane("demo-a", { locked: true });
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "demo-a");
    assert.deepEqual(usePluginUiStore.getState().splitPluginLaunchParams, { locked: true });

    // Toggle same ID closes it
    store.togglePluginSplitPane("demo-a");
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, null);
    assert.equal(usePluginUiStore.getState().splitPluginLaunchParams, null);

    // Toggle opens new ID, switching directly to another ID replaces cleanly
    store.togglePluginSplitPane("demo-a", { mode: "a" });
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "demo-a");
    store.togglePluginSplitPane("demo-b", { mode: "b" });
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "demo-b");
    assert.deepEqual(usePluginUiStore.getState().splitPluginLaunchParams, { mode: "b" });

    // Header visibility override & runtime badge
    store.setHeaderVisible("demo-b", false);
    assert.equal(usePluginUiStore.getState().headerVisible["demo-b"], false);

    store.setSplitPluginBadge("demo-b", { text: "满帧", tone: "ok" });
    assert.deepEqual(usePluginUiStore.getState().splitPluginBadges["demo-b"], {
      text: "满帧",
      tone: "ok",
    });

    store.setSplitPluginBadge("demo-b", { text: "   " });
    assert.equal(usePluginUiStore.getState().splitPluginBadges["demo-b"], null);

    store.closePluginSplitPane();
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, null);
  });

  it("clamps requested plugin split-pane width safely while preserving chat floor and percentage ceiling", () => {
    // Wide desktop (1400px workspace): 560px request satisfies cleanly & widens from 440px
    const wide = computeRequestedSplitWidth({
      requestedPx: 560,
      currentPx: 440,
      workspaceWidth: 1400,
      drawerWidth: 0,
      minChatPx: 300,
    });
    assert.deepEqual(wide, {
      widthPx: 560,
      maxAllowedPx: 1064,
      satisfied: true,
      changed: true,
    });

    // Already wider than requested: keeps current width without shrinking
    const alreadyWide = computeRequestedSplitWidth({
      requestedPx: 540,
      currentPx: 620,
      workspaceWidth: 1400,
      drawerWidth: 0,
      minChatPx: 300,
    });
    assert.equal(alreadyWide.widthPx, 620);
    assert.equal(alreadyWide.satisfied, true);
    assert.equal(alreadyWide.changed, false);

    // Narrow workspace (760px) with 300px chat floor -> maxAllowed 460px, reports satisfied=false
    const narrow = computeRequestedSplitWidth({
      requestedPx: 560,
      currentPx: 380,
      workspaceWidth: 760,
      drawerWidth: 0,
      minChatPx: 300,
    });
    assert.equal(narrow.widthPx, 460);
    assert.equal(narrow.maxAllowedPx, 460);
    assert.equal(narrow.satisfied, false);
    assert.equal(narrow.changed, true);

    // Drawer open (260px) reduces available workspace cleanly
    const withDrawer = computeRequestedSplitWidth({
      requestedPx: 560,
      currentPx: 400,
      workspaceWidth: 1120,
      drawerWidth: 260,
      minChatPx: 320,
    });
    assert.equal(withDrawer.maxAllowedPx, 540);
    assert.equal(withDrawer.widthPx, 540);
    assert.equal(withDrawer.satisfied, false);

    // Narrow 920x800 repro (workspaceWidth = 644, savedSplitWidthPx = null, default = 560):
    // MUST clamp initial width to 324px so chat keeps >= 320px!
    const narrowInitial = resolveInitialPluginSplitWidth({
      defaultWidthPx: 560,
      savedSplitWidthPx: null,
      workspaceWidth: 644,
      drawerWidth: 0,
      minChatPx: 320,
    });
    assert.equal(narrowInitial, 324);
    assert.ok(644 - narrowInitial >= 320);

    // Wide workspace with narrower saved width widens to default (560px)
    const wideInitial = resolveInitialPluginSplitWidth({
      defaultWidthPx: 560,
      savedSplitWidthPx: 420,
      workspaceWidth: 1400,
      drawerWidth: 0,
      minChatPx: 320,
    });
    assert.equal(wideInitial, 560);

    // Wide workspace with wider saved width preserves user's wider width
    const widePreserved = resolveInitialPluginSplitWidth({
      defaultWidthPx: 560,
      savedSplitWidthPx: 640,
      workspaceWidth: 1400,
      drawerWidth: 0,
      minChatPx: 320,
    });
    assert.equal(widePreserved, 640);

    // Host-expanded workspace (1290px) requesting 918px for ego-browser (902px min + 16px margin):
    // MUST grant exact 918px while leaving 372px (>= 300px) for chat!
    const hostExpandedFit = computeRequestedSplitWidth({
      requestedPx: 918,
      currentPx: 560,
      workspaceWidth: 1290,
      drawerWidth: 0,
      minChatPx: 300,
    });
    assert.equal(hostExpandedFit.widthPx, 918);
    assert.equal(hostExpandedFit.satisfied, true);
    assert.equal(hostExpandedFit.changed, true);
    assert.ok(1290 - hostExpandedFit.widthPx >= 300);

    // Verify additive NativeWindowDockStatus & NativeHostFitResult shapes compile & round-trip
    const status: NativeWindowDockStatus = {
      plugin_id: "ego-browser",
      supported: true,
      installed: true,
      exe_found: true,
      cli_found: true,
      running: true,
      docked: true,
      visible: true,
      locked: false,
      hwnd: 123456,
      dock_mode: "side_snap",
      clamped: true,
      min_width: 902,
      min_height: 609,
    };
    assert.equal(status.dock_mode, "side_snap");
    assert.equal(status.clamped, true);
    assert.equal(status.min_width, 902);

    const fitResult: NativeHostFitResult = {
      expanded: true,
      added_width_logical: 120,
      work_area_capped: false,
    };
    assert.equal(fitResult.expanded, true);
    assert.equal(fitResult.added_width_logical, 120);

    const embState: EmbeddedWebviewState = {
      supported: false,
      active_space: "default",
      spaces: ["default"],
      active_tab_id: null,
      tabs: [],
      visible: false,
      locked: false,
      picker_active: false,
      console_error_count: 0,
    };
    assert.equal(embState.active_space, "default");
    assert.equal(embState.console_error_count, 0);
  });

  it("enqueues, dedupes, and drains composer context chips cleanly in workbenchStore", () => {
    const wb = useWorkbenchStore.getState();
    wb.drainComposerChips();
    assert.deepEqual(useWorkbenchStore.getState().pendingComposerChips, []);

    const id1 = wb.enqueueComposerChip({
      id: "browser:btn-submit",
      kind: "browser",
      label: "<button> #submit",
      value: "https://example.com",
      snippet: "URL: https://example.com\nSelector: #submit",
    });
    assert.equal(id1, "browser:btn-submit");

    // Re-enqueuing same id updates in place rather than duplicating
    wb.enqueueComposerChip({
      id: "browser:btn-submit",
      kind: "browser",
      label: "<button> #submit (updated)",
      value: "https://example.com/v2",
      snippet: "updated",
    });
    wb.enqueueComposerChip({
      kind: "code",
      label: "app.ts · L10",
      value: "src/app.ts#L10",
    });

    const drained = wb.drainComposerChips();
    assert.equal(drained.length, 2);
    assert.equal(drained[0].id, "browser:btn-submit");
    assert.equal(drained[0].label, "<button> #submit (updated)");
    assert.equal(drained[1].kind, "code");
    assert.ok(drained[1].id.startsWith("code:"));

    // Second drain is empty
    assert.deepEqual(wb.drainComposerChips(), []);
    assert.deepEqual(useWorkbenchStore.getState().pendingComposerChips, []);
  });

  it("handles proactive AI embedded browser reveal/hide events with dismissal & tab guards", () => {
    const browserPlugin = makePlugin({
      tool_id: "emb-browser",
      has_embedded_webview: true,
    });
    const otherPlugin = makePlugin({
      tool_id: "other-split",
      has_embedded_webview: false,
    });
    const disabledBrowser = makePlugin({
      tool_id: "disabled-browser",
      enabled: false,
      has_embedded_webview: true,
    });
    const builtinBrowser = makePlugin({
      tool_id: "builtin-browser",
      builtin: true,
      has_embedded_webview: true,
    });

    // 1. Dynamic plugin lookup rejects disabled, builtin, and non-embedded plugins
    assert.equal(findEmbeddedBrowserPlugin([otherPlugin, disabledBrowser, builtinBrowser]), null);
    assert.equal(
      findEmbeddedBrowserPlugin([otherPlugin, disabledBrowser, browserPlugin])?.tool_id,
      "emb-browser"
    );

    const store = usePluginUiStore.getState();
    store.closePluginSplitPane(false);
    let activeTab = "studio";
    const deps = (plugins = [otherPlugin, browserPlugin]) => ({
      plugins,
      activeTab,
      setActiveTab: (t: "threads") => {
        activeTab = t;
      },
      activeSplitPluginId: usePluginUiStore.getState().activeSplitPluginId,
      openPluginSplitPane: usePluginUiStore.getState().openPluginSplitPane,
      closePluginSplitPane: usePluginUiStore.getState().closePluginSplitPane,
      wasDismissedRecently: usePluginUiStore.getState().wasPluginSplitDismissedRecently,
    });

    // 2. ai_reveal (force: true) switches activeTab to threads & opens browser plugin
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_reveal", reveal: true, force: true, reason: "open_tab", tab_id: "t1" },
        deps()
      ),
      "revealed"
    );
    assert.equal(activeTab, "threads");
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "emb-browser");
    assert.equal(usePluginUiStore.getState().splitPluginLaunchParams?.engine, "embedded");
    assert.equal(usePluginUiStore.getState().splitPluginLaunchParams?.source, "ai");
    assert.equal(usePluginUiStore.getState().splitPluginLaunchParams?.tabId, "t1");

    // 3. Non-force ai_reveal respects recent user dismissal & does not yank from studio tab
    usePluginUiStore.getState().closePluginSplitPane(true);
    assert.equal(usePluginUiStore.getState().wasPluginSplitDismissedRecently("emb-browser"), true);
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_reveal", reveal: true, force: false, reason: "act" },
        deps()
      ),
      "ignored"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, null);

    // 4. Force ai_reveal overrides recent user dismissal
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_reveal", reveal: true, force: true, reason: "explicit_show" },
        deps()
      ),
      "revealed"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "emb-browser");

    // Non-force ai_reveal on studio tab does not yank user away
    usePluginUiStore.getState().openPluginSplitPane("other-split");
    activeTab = "studio";
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_reveal", reveal: true, force: false, reason: "switch_tab" },
        deps()
      ),
      "ignored"
    );
    assert.equal(activeTab, "studio");

    // 5. ai_hide never closes an unrelated active plugin split pane, only the browser plugin
    assert.equal(
      applyEmbeddedBrowserHostEvent({ kind: "ai_hide", reveal: false, force: true }, deps()),
      "ignored"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "other-split");

    usePluginUiStore.getState().openPluginSplitPane("emb-browser");
    assert.equal(
      applyEmbeddedBrowserHostEvent({ kind: "ai_hide", reveal: false, force: true }, deps()),
      "hidden"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, null);

    // 6. Routine lifecycle events are ignored
    for (const k of ["tabs_changed", "page_load", "navigation", "picker_changed", "download", "history_changed"]) {
      assert.equal(applyEmbeddedBrowserHostEvent({ kind: k }, deps()), "ignored");
    }

    // 7. Specialized embedded-webview plugins (google-flow / google-colab) are NOT hijacked to ego-browser
    const egoBrowser: PluginInfo = {
      id: "ego-browser",
      tool_id: "ego-browser",
      enabled: true,
      has_embedded_webview: true,
      ui: { split_pane_enabled: true },
    };
    const googleFlow: PluginInfo = {
      id: "google-flow",
      tool_id: "google-flow",
      enabled: true,
      has_embedded_webview: true,
      ui: { split_pane_enabled: true },
    };
    activeTab = "threads";
    usePluginUiStore.getState().openPluginSplitPane("google-flow", {
      flowPrompt: "cyberpunk rain dolly in",
      flowMode: "text",
    });
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_reveal", reveal: true, force: true, reason: "act", tab_id: "t-flow" },
        deps([egoBrowser, googleFlow])
      ),
      "revealed"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "google-flow");
    assert.equal(
      usePluginUiStore.getState().splitPluginLaunchParams?.flowPrompt,
      "cyberpunk rain dolly in"
    );

    // ai_hide closes the currently active embedded-webview plugin (google-flow)
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_hide", reveal: false, force: true },
        deps([egoBrowser, googleFlow])
      ),
      "hidden"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, null);

    // When no embedded-webview plugin is active, ego-browser is preferred even if google-flow appears first
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        { kind: "ai_reveal", reveal: true, force: true, reason: "open_tab", tab_id: "t-gen" },
        deps([googleFlow, egoBrowser])
      ),
      "revealed"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "ego-browser");

    // 8. Declarative `ui.url_patterns` routes matching URLs directly to the owning plugin
    const customWebPlugin: PluginInfo = {
      id: "custom-workbench",
      tool_id: "custom-workbench",
      enabled: true,
      has_embedded_webview: true,
      ui: {
        split_pane_enabled: true,
        url_patterns: ["compute.example.org", "labs.example.org/app/studio"],
      },
    };
    usePluginUiStore.getState().closePluginSplitPane(false);
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        {
          kind: "ai_reveal",
          reveal: true,
          force: true,
          reason: "open_tab",
          tab_id: "t-wb",
          url: "https://compute.example.org/notebook#create=true",
        },
        deps([egoBrowser, customWebPlugin])
      ),
      "revealed"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "custom-workbench");

    // 9. Explicit `plugin_id` takes precedence over URL or generic fallback
    usePluginUiStore.getState().closePluginSplitPane(false);
    assert.equal(
      applyEmbeddedBrowserHostEvent(
        {
          kind: "ai_reveal",
          reveal: true,
          force: true,
          reason: "open_tab",
          tab_id: "t-exp",
          plugin_id: "google-flow",
          url: "https://unrelated.example.com/",
        },
        deps([egoBrowser, googleFlow, customWebPlugin])
      ),
      "revealed"
    );
    assert.equal(usePluginUiStore.getState().activeSplitPluginId, "google-flow");
  });
});

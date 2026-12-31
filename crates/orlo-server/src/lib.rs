//! Orlo in-process Axum HTTP + SSE server.
//!
//! Serves migrated native routes directly from `orlo-core`, enforces Bearer / `?token=` auth
//! and localhost-only CORS, hosts static SPA assets, broadcasts global SSE events (including
//! cross-process SQLite `PRAGMA data_version` notifications), and transparently reverse-proxies
//! unmigrated `/api/*` routes (including streaming SSE) to an optional lazy Python Sidecar.

mod lifecycle;
mod routes;
mod state;
#[cfg(test)]
mod tests;

pub use lifecycle::{start_on_listener, start_on_listener_with_desktop};
pub use state::{
    bind_sync, is_loopback_upstream, AppState, ServerConfig, ServerHandle, StaticUpstream,
    UpstreamResolver, UpstreamTarget,
};

use axum::extract::DefaultBodyLimit;
use axum::middleware;
use axum::routing::{any, delete, get, patch, post, put};
use axum::Router;
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer};

use crate::routes::bots::*;
use crate::routes::browser::*;
use crate::routes::desktop::*;
use crate::routes::programs::*;
use crate::routes::projects::*;
use crate::routes::pty::*;
use crate::routes::remote::*;
use crate::routes::supervisor::*;
use crate::routes::system::*;
use crate::routes::workflows::*;
use crate::state::{
    auth_middleware, fallback_handler, is_allowed_origin, serve_asset, serve_favicon, serve_index,
};

pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _req| {
            origin.to_str().map(is_allowed_origin).unwrap_or(false)
        }))
        .allow_credentials(true)
        .allow_methods(AllowMethods::mirror_request())
        .allow_headers(AllowHeaders::mirror_request());

    Router::new()
        // Static SPA & assets
        .route("/", get(serve_index))
        .route("/mobile-inbox", get(serve_index))
        .route("/assets/{*asset_path}", get(serve_asset))
        .route("/favicon.ico", get(serve_favicon))
        // E3: Mobile Inbox Remote Access (Desktop Admin Only)
        .route("/api/remote-access/status", get(api_remote_access_status))
        .route("/api/remote-access/config", put(api_remote_access_update))
        .route(
            "/api/remote-access/rotate-token",
            post(api_remote_access_rotate_token),
        )
        .route("/api/remote-access/revoke", post(api_remote_access_revoke))
        // E5: Lazy On-Demand ConPTY Terminal Drawer
        .route("/api/pty/sessions", get(api_pty_list).post(api_pty_spawn))
        .route("/api/pty/sessions/{session_id}", delete(api_pty_kill))
        .route("/api/pty/sessions/{session_id}/stream", get(api_pty_stream))
        .route("/api/pty/sessions/{session_id}/input", post(api_pty_input))
        .route("/api/pty/sessions/{session_id}/resize", post(api_pty_resize))
        // Built-In Desktop WebView2 Embedded Browser Bridge
        .route("/api/browser/status", get(api_browser_status))
        .route("/api/browser/open", post(api_browser_open))
        .route("/api/browser/tabs/switch", post(api_browser_switch_tab))
        .route("/api/browser/tabs/close", post(api_browser_close_tab))
        .route("/api/browser/spaces/switch", post(api_browser_switch_space))
        .route("/api/browser/navigate", post(api_browser_navigate))
        .route("/api/browser/history", post(api_browser_history))
        .route("/api/browser/snapshot", post(api_browser_snapshot))
        .route("/api/browser/act", post(api_browser_act))
        .route("/api/browser/eval", post(api_browser_eval))
        .route("/api/browser/console", post(api_browser_console))
        .route("/api/browser/network", post(api_browser_network))
        .route("/api/browser/viewport", post(api_browser_viewport))
        .route("/api/browser/screenshot", post(api_browser_screenshot))
        .route("/api/browser/panel", post(api_browser_panel))
        .route("/api/browser/captures/{filename}", get(api_browser_get_capture))
        // Built-In Desktop Computer-Use Bridge (Win32 UIA / PrintWindow / Scoped Actions)
        .route("/api/desktop/status", get(api_desktop_status))
        .route(
            "/api/desktop/windows",
            get(api_desktop_windows_get).post(api_desktop_windows_post),
        )
        .route("/api/desktop/bind", post(api_desktop_bind))
        .route("/api/desktop/unbind", post(api_desktop_unbind))
        .route("/api/desktop/emergency_stop", post(api_desktop_emergency_stop))
        .route("/api/desktop/snapshot", post(api_desktop_snapshot))
        .route("/api/desktop/read_text", post(api_desktop_read_text))
        .route("/api/desktop/act", post(api_desktop_act))
        .route("/api/desktop/screenshot", post(api_desktop_screenshot))
        .route("/api/desktop/captures/{filename}", get(api_desktop_get_capture))
        // Health & Overview
        .route("/api/health", get(api_health))
        .route("/api/overview", get(api_overview))
        // Projects, Git Worktrees, Diff & Quick Actions (Batch 6)
        .route("/api/projects", get(api_list_projects).post(api_add_project))
        .route(
            "/api/projects/{project_id}",
            put(api_update_project).delete(api_delete_project),
        )
        .route(
            "/api/projects/{project_id}/capabilities",
            get(api_get_project_capabilities),
        )
        .route(
            "/api/projects/{project_id}/worktrees",
            get(api_list_worktrees)
                .post(api_create_worktree)
                .delete(api_delete_worktree),
        )
        .route("/api/projects/{project_id}/diff", get(api_get_project_diff))
        .route(
            "/api/projects/{project_id}/files",
            get(api_list_project_files),
        )
        .route(
            "/api/projects/{project_id}/diff/files",
            get(api_list_project_diff_files),
        )
        .route(
            "/api/projects/{project_id}/diff/file",
            get(api_get_project_diff_file),
        )
        .route(
            "/api/projects/{project_id}/diff/revert",
            post(api_revert_project_diff_file),
        )
        .route("/api/projects/{project_id}/git/branches", get(api_list_project_branches))
        .route("/api/projects/{project_id}/git/checkout", post(api_git_checkout))
        .route("/api/projects/{project_id}/git/stage", post(api_git_stage))
        .route("/api/projects/{project_id}/git/commit", post(api_git_commit))
        .route(
            "/api/projects/{project_id}/git/suggest-commit-message",
            post(api_git_suggest_commit_message),
        )
        .route(
            "/api/projects/{project_id}/git/worktree/merge",
            post(api_git_worktree_merge),
        )
        .route(
            "/api/projects/{project_id}/quick-actions/{action_id}/run",
            post(api_run_quick_action),
        )
        // Settings, Env Probe, Notifications, Plugins & MCP (Batch 6)
        .route("/api/logs/download", get(api_download_logs))
        .route("/api/diagnostics/env", get(api_diagnostics_env))
        .route("/api/settings", get(api_get_settings).put(api_update_settings))
        .route("/api/settings/open-dir", post(api_open_local_dir))
        // GitHub Releases Update Checker & Package Downloader
        .route("/api/updates/status", get(api_updates_status))
        .route("/api/updates/check", post(api_updates_check))
        .route("/api/updates/download", post(api_updates_download))
        .route("/api/updates/cancel", post(api_updates_cancel))
        .route("/api/updates/install", post(api_updates_install))
        .route("/api/updates/reveal", post(api_updates_reveal))
        .route("/api/updates/config", put(api_updates_config))
        .route(
            "/api/privacy/audit",
            get(api_get_privacy_audit).delete(api_clear_privacy_audit),
        )
        .route("/api/privacy/test", post(api_test_privacy_sample))
        // R1: Unified CLI/ACP Auth Probe & Login Launcher
        .route("/api/auth/providers", get(api_auth_providers))
        .route("/api/auth/check", post(api_auth_check))
        .route("/api/auth/login", post(api_auth_login))
        // R5: Open Theme API & Local Wallpapers
        .route("/api/themes", get(api_list_themes).post(api_save_theme))
        .route(
            "/api/themes/active",
            get(api_get_active_theme).put(api_apply_theme),
        )
        .route("/api/themes/apply", post(api_apply_theme))
        .route("/api/themes/reset", post(api_reset_theme))
        .route("/api/themes/generate", post(api_generate_theme))
        .route(
            "/api/themes/wallpapers",
            get(api_list_theme_wallpapers)
                .post(api_upload_theme_wallpaper)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/api/themes/wallpapers/{filename}",
            get(api_get_theme_wallpaper).delete(api_delete_theme_wallpaper),
        )
        .route("/api/themes/{theme_id}", delete(api_delete_theme))
        .route("/api/notifications/history", get(api_notifications_history))
        .route("/api/notifications/test", post(api_notifications_test))
        .route("/api/internal/notify", post(api_internal_notify))
        .route("/api/plugins", get(api_list_plugins).post(api_upsert_plugin))
        .route("/api/plugins/import", post(api_import_plugins))
        .route("/api/plugins/marketplace", get(api_plugin_marketplace))
        .route(
            "/api/plugins/marketplace/sources",
            put(api_save_plugin_marketplace_sources),
        )
        .route("/api/plugins/install", post(api_install_plugin))
        .route("/api/plugins/check-updates", post(api_check_plugin_updates))
        .route("/api/plugins/scaffold", post(api_scaffold_plugin))
        .route("/api/plugins/pack", post(api_pack_plugin))
        .route("/api/plugins/serialkit/start", post(api_start_serialkit))
        .route(
            "/api/plugins/{tool_id}",
            patch(api_patch_plugin).delete(api_delete_plugin),
        )
        .route("/api/plugins/{tool_id}/update", post(api_update_plugin))
        .route("/api/plugins/{tool_id}/proxy", any(api_plugin_proxy_root))
        .route("/api/plugins/{tool_id}/proxy/", any(api_plugin_proxy_root))
        .route("/api/plugins/{tool_id}/proxy/{*subpath}", any(api_plugin_proxy))
        .route("/api/plugins/{tool_id}/frame/{frame_token}", any(api_plugin_frame_redirect))
        .route("/api/plugins/{tool_id}/frame/{frame_token}/", any(api_plugin_frame_proxy_root))
        .route("/api/plugins/{tool_id}/frame/{frame_token}/{*subpath}", any(api_plugin_frame_proxy))
        .route("/api/plugins/{tool_id}/bridge", post(api_plugin_bridge))
        .route("/api/plugins/{tool_id}/client.js", get(api_plugin_client_js))
        .route("/api/plugins/{tool_id}/dsh/config", get(api_plugin_dsh_config))
        .route(
            "/api/plugins/{tool_id}/dsh/agent",
            get(api_plugin_dsh_agent_get).post(api_plugin_dsh_agent_post),
        )
        .route("/api/plugins/{tool_id}/dsh/op", post(api_plugin_dsh_op))
        .route("/api/plugins/{tool_id}/dsh/{*subpath}", any(api_plugin_dsh_fallback))
        .route(
            "/api/mcp-servers",
            get(api_list_mcp_servers).post(api_upsert_mcp_server),
        )
        .route("/api/mcp-servers/import", post(api_import_mcp_servers))
        .route(
            "/api/mcp-servers/{name}",
            patch(api_patch_mcp_server).delete(api_delete_mcp_server),
        )
        // Tool Packs (Batch 6)
        .route(
            "/api/tool-packs",
            get(api_list_tool_packs).post(api_create_tool_pack),
        )
        .route(
            "/api/tool-packs/{pack_id}",
            patch(api_patch_tool_pack).delete(api_delete_tool_pack),
        )
        .route("/api/tool-packs/resolve", post(api_resolve_tool_packs))
        // Usage & Quota Providers (Batch 6)
        .route("/api/usage/quotas", get(api_get_usage_quotas))
        .route("/api/usage/analytics", get(api_get_usage_analytics))
        .route(
            "/api/usage/pricing",
            get(api_get_usage_pricing).post(api_save_usage_pricing),
        )
        .route(
            "/api/usage/providers",
            get(api_list_usage_providers).post(api_upsert_usage_provider),
        )
        .route(
            "/api/usage/providers/{provider_id}",
            delete(api_delete_usage_provider),
        )
        .route(
            "/api/usage/providers/{provider_id}/test",
            post(api_test_usage_provider),
        )
        .route("/api/usage/quotas/push", post(api_push_usage_quotas))
        // Threads & Pure-Rust ACP Supervisor (Batch 5b)
        .route("/api/threads", get(api_list_threads).post(api_create_thread))
        .route("/api/threads/search-messages", get(api_search_thread_messages))
        .route(
            "/api/attachments",
            post(api_upload_chat_attachment).layer(DefaultBodyLimit::max(20 * 1024 * 1024)),
        )
        .route(
            "/api/attachments/from-path",
            post(api_attach_chat_image_from_path),
        )
        .route(
            "/api/attachments/file",
            post(api_upload_dropped_file).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/attachments/{stored_name}", get(api_get_chat_attachment))
        .route(
            "/api/threads/{session_id}",
            patch(api_rename_thread).delete(api_delete_thread),
        )
        .route(
            "/api/threads/{session_id}/generate-title",
            post(api_generate_thread_title),
        )
        .route("/api/supervisor/providers", get(api_list_providers))
        .route(
            "/api/supervisor/providers/{provider_id}/config-options",
            get(api_get_provider_config_options),
        )
        .route(
            "/api/acp/providers",
            get(api_list_providers).post(api_upsert_provider),
        )
        .route(
            "/api/acp/providers/{provider_id}",
            patch(api_patch_provider).delete(api_delete_provider),
        )
        .route(
            "/api/acp/providers/{provider_id}/test",
            post(api_test_provider),
        )
        .route(
            "/api/supervisor/sessions/{session_id}",
            get(api_get_supervisor_session).delete(api_close_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/resume",
            post(api_resume_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/switch-provider",
            post(api_switch_supervisor_provider),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/compact",
            post(api_compact_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/digest",
            get(api_get_supervisor_session_digest),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/fork",
            post(api_fork_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/side-question",
            post(api_create_side_question_session),
        )
        .route(
            "/api/supervisor/side-question",
            post(api_create_standalone_side_question),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/switch-worktree",
            post(api_switch_supervisor_worktree),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/events",
            get(api_list_supervisor_session_events),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/prompt",
            post(api_prompt_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/queue/{queue_id}/steer",
            post(api_steer_queued_prompt),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/queue/{queue_id}",
            delete(api_remove_queued_prompt),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/cancel",
            post(api_cancel_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/permissions/{request_id}",
            post(api_resolve_supervisor_permission),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/config",
            post(api_set_supervisor_config),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/policy",
            post(api_set_supervisor_policy),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/rewind",
            post(api_rewind_supervisor_session),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/apply-patch",
            post(api_apply_supervisor_patch),
        )
        .route(
            "/api/supervisor/sessions/{session_id}/stream",
            get(api_stream_supervisor_session),
        )
        // Batch 8: Runs, Artifacts, Locks, Proposals, Inbox, Run Supervisor & Tracker
        .route("/api/runs", get(api_list_runs).post(api_start_run))
        .route("/api/runs/{run_id}", get(api_get_run).delete(api_delete_run))
        .route("/api/runs/{run_id}/approve", post(api_approve_run))
        .route("/api/runs/{run_id}/retry", post(api_retry_run))
        .route("/api/runs/{run_id}/cancel", post(api_cancel_run))
        .route(
            "/api/runs/{run_id}/rerun-from/{step_id}",
            post(api_rerun_from_step),
        )
        .route(
            "/api/runs/{run_id}/artifacts/{artifact_id}",
            get(api_download_artifact),
        )
        .route(
            "/api/runs/{run_id}/artifacts/{artifact_id}/reveal",
            post(api_reveal_artifact),
        )
        .route("/api/runs/{run_id}/reveal", post(api_reveal_run_dir))
        .route(
            "/api/runs/{run_id}/uploads",
            post(api_upload_run_artifact).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/api/runs/{run_id}/supervisor/sessions",
            get(api_list_run_supervisor_sessions).post(api_create_run_supervisor_session),
        )
        .route(
            "/api/runs/{run_id}/tracker/session",
            post(api_run_tracker_session),
        )
        .route(
            "/api/runs/{run_id}/tracker/auto-track",
            post(api_run_tracker_auto_track),
        )
        .route(
            "/api/runs/{run_id}/tracker/review",
            post(api_run_tracker_review),
        )
        .route("/api/locks", get(api_list_locks).post(api_acquire_lock))
        .route("/api/locks/renew", post(api_renew_lock))
        .route("/api/locks/prune", post(api_prune_locks))
        .route("/api/locks/{*resource}", delete(api_release_lock))
        .route("/api/proposals", get(api_list_proposals))
        .route(
            "/api/proposals/{proposal_id}/review",
            post(api_review_proposal),
        )
        .route("/api/harness/tree", get(api_get_harness_tree))
        .route("/api/runs/{run_id}/evolve", post(api_evolve_run))
        .route("/api/threads/{session_id}/evolve", post(api_evolve_thread))
        .route("/api/eval/suites", get(api_list_eval_suites))
        .route("/api/eval/run", post(api_run_eval_suite))
        .route("/api/eval/reports", get(api_list_eval_reports))
        .route(
            "/api/runs/{run_id}/harness-ledger",
            get(api_get_run_harness_ledger),
        )
        .route("/api/programs", get(api_list_programs).post(api_create_program))
        .route(
            "/api/programs/{program_id}",
            get(api_get_program).delete(api_delete_program),
        )
        .route("/api/programs/{program_id}/dispatch", post(api_dispatch_program))
        .route("/api/programs/{program_id}/board", post(api_convene_program_board))
        .route(
            "/api/programs/{program_id}/board/{review_id}/decide",
            post(api_decide_program_board),
        )
        .route("/api/programs/{program_id}/evolve", post(api_evolve_program))
        .route("/api/inbox", get(api_get_inbox))
        .route("/api/inbox/dismiss", post(api_dismiss_inbox_alert))
        // Batch 8: Bots, Webhooks & Bot Swarm
        .route("/api/bots", get(api_list_bots).post(api_create_bot))
        .route("/api/bots/templates", get(api_list_bot_templates))
        .route("/api/bots/feed", get(api_list_bot_feed))
        .route("/api/bots/runs", get(api_list_bot_runs))
        .route("/api/bots/generate-draft", post(api_generate_bot_draft))
        .route(
            "/api/bots/{bot_id}",
            put(api_update_bot).delete(api_delete_bot),
        )
        .route("/api/bots/{bot_id}/toggle", post(api_toggle_bot))
        .route("/api/bots/{bot_id}/trigger", post(api_trigger_bot))
        .route("/api/bots/{bot_id}/dry-run", post(api_dry_run_bot))
        .route("/api/webhooks/{bot_id}", post(api_bot_webhook))
        .route("/api/swarm/runs/{run_id}", get(api_get_swarm_run))
        .route("/api/swarm/runs/{run_id}/spawn", post(api_spawn_swarm_bot))
        .route("/api/swarm/runs/{run_id}/control", post(api_control_swarm))
        .route("/api/swarm/boards", get(api_list_swarm_boards))
        .route("/api/swarm/boards/spawn", post(api_spawn_swarm_board))
        .route("/api/swarm/boards/{scope_id}", get(api_get_swarm_board))
        .route("/api/swarm/boards/{scope_id}/post", post(api_post_swarm_board))
        .route(
            "/api/swarm/boards/{scope_id}/control",
            post(api_control_swarm_board),
        )
        // Batch 7: Workflows, Declarative Graph IR, Skills & Studio Copilot
        .route("/api/workflows", get(api_list_workflows).post(api_create_workflow))
        .route("/api/workflows/reload", post(api_reload_workflows))
        .route("/api/graphs", get(api_list_graphs).post(api_create_graph))
        .route("/api/graphs/validate", post(api_validate_graph))
        .route("/api/graphs/import-skill", post(api_import_skill))
        .route(
            "/api/graphs/{workflow_id}",
            get(api_get_graph).put(api_save_graph).delete(api_delete_graph),
        )
        .route("/api/skills", get(api_list_skills))
        .route("/api/skills/{skill_name}", get(api_get_skill_detail))
        .route("/api/copilot/sessions", post(api_create_copilot_session))
        .route(
            "/api/copilot/sessions/{session_id}",
            get(api_get_copilot_session).delete(api_close_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/chat",
            post(api_chat_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/cancel",
            post(api_cancel_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/config",
            post(api_config_copilot_session),
        )
        .route(
            "/api/copilot/sessions/{session_id}/stream",
            get(api_stream_copilot_session),
        )
        // Batch 7: Multi-ACP Orchestrator
        .route("/api/orchestrator/catalog", get(api_orchestrator_catalog))
        .route("/api/orchestrator/profiles", get(api_orchestrator_profiles))
        .route(
            "/api/orchestrator/profiles/{profile_id}",
            put(api_orchestrator_upsert_profile).delete(api_orchestrator_delete_profile),
        )
        .route("/api/orchestrator/default", post(api_orchestrator_set_default))
        .route(
            "/api/orchestrator/session/{session_id}/profile",
            post(api_orchestrator_set_session_profile),
        )
        .route("/api/orchestrator/delegate", post(api_orchestrator_delegate))
        .route("/api/orchestrator/jobs", get(api_orchestrator_list_jobs))
        .route("/api/orchestrator/jobs/{delegation_id}", get(api_orchestrator_job_status))
        .route("/api/orchestrator/steer", post(api_orchestrator_steer))
        .route("/api/orchestrator/fanout", post(api_orchestrator_fanout))
        .route("/api/orchestrator/dispatch", post(api_orchestrator_dispatch))
        // Batch 7: FTS5 Bi-temporal Memory Bank
        .route("/api/memories", get(api_list_memories).post(api_create_memory))
        .route("/api/memories/stats", get(api_memory_stats))
        .route("/api/memories/search", post(api_search_memories))
        .route(
            "/api/memories/{memory_id}",
            patch(api_update_memory).delete(api_delete_memory),
        )
        .route(
            "/api/memories/{memory_id}/invalidate",
            post(api_invalidate_memory),
        )
        .route(
            "/api/memories/{memory_id}/restore",
            post(api_restore_memory),
        )
        .route(
            "/api/memories/extract/{session_id}",
            post(api_extract_memory),
        )
        // R4: Active Agent & Scheduled Silent Memory Extraction
        .route("/api/memories/extract-agent", post(api_extract_memory_agent))
        .route("/api/memories/consolidate", post(api_consolidate_memories))
        .route("/api/hooks", get(api_list_hooks).post(api_upsert_hook))
        .route("/api/hooks/{hook_id}", delete(api_delete_hook))
        .route(
            "/api/memories/silent-extract/status",
            get(api_silent_extract_status),
        )
        .route(
            "/api/memories/silent-extract/config",
            put(api_silent_extract_update_config),
        )
        .route(
            "/api/memories/silent-extract/tick",
            post(api_silent_extract_tick),
        )
        // Diagnostics, FS, Logs
        .route("/api/diagnostics/perf", get(api_diagnostics_perf))
        .route("/api/diagnostics/trim", post(api_diagnostics_trim))
        .route("/api/diagnostics/cleanup", post(api_diagnostics_cleanup))
        .route("/api/fs/browse", get(api_fs_browse))
        .route("/api/fs/pick", post(api_fs_pick))
        .route("/api/fs/preview", get(api_fs_preview))
        .route(
            "/api/fs/preview-asset/{cap_id}/{*rel_path}",
            get(api_fs_preview_asset),
        )
        .route("/api/fs/write", post(api_fs_write))
        .route("/api/fs/reveal", post(api_fs_reveal))
        .route("/api/fs/open", post(api_fs_open))
        .route("/api/logs", get(api_get_logs).delete(api_clear_logs))
        // Managed & ACP Background Tasks
        .route("/api/bg-tasks", get(api_list_bg_tasks).post(api_spawn_bg_task))
        .route("/api/bg-tasks/clear", post(api_clear_bg_tasks))
        .route("/api/bg-tasks/{task_id}", delete(api_delete_bg_task))
        .route("/api/bg-tasks/{task_id}/logs", get(api_get_bg_task_logs))
        .route("/api/bg-tasks/{task_id}/stop", post(api_stop_bg_task))
        // Dedicated Sub-ACP Delegations
        .route("/api/delegations", get(api_list_delegations))
        .route("/api/delegations/{delegation_id}/stop", post(api_stop_delegation))
        // Global SSE
        .route("/api/events", get(api_events))
        // Transparent streaming reverse proxy for unmigrated routes (including unmigrated methods on shared paths)
        .fallback(fallback_handler)
        .method_not_allowed_fallback(fallback_handler)
        .layer(middleware::from_fn_with_state(state.clone(), auth_middleware))
        .layer(cors)
        .with_state(state)
}

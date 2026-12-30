//! Server bootstrap, background watchers/schedulers, and graceful shutdown lifecycle.

use crate::build_router;
use crate::state::{AppState, ServerConfig, ServerHandle};
use orlo_core::acp::NativeAcpManager;
use orlo_core::bots::BotManager;
use orlo_core::copilot::StudioCopilotManager;
use orlo_core::engine::RunEngine;
use orlo_core::mcp::{self, PluginProbeManager};
use orlo_core::orchestrator::OrchestratorManager;
use orlo_core::paths::get_web_dist_dir;
use orlo_core::settings::{self, NotifierManager};
use orlo_core::store::DbVersionWatcher;
use orlo_core::supervisor::SupervisorManager;
use orlo_core::swarm::SwarmEngine;
use orlo_core::usage::UsageQuotaRegistry;
use orlo_core::{memory, services};
use serde_json::{json, Value};
use std::io;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, watch};

/// Starts the Axum server on a pre-bound `std::net::TcpListener`, plus the background SQLite watcher.
pub async fn start_on_listener(
    std_listener: std::net::TcpListener,
    config: ServerConfig,
) -> io::Result<ServerHandle> {
    let desktop_use = orlo_core::desktop_use::default_desktop_host(config.data_dir.clone());
    start_on_listener_with_desktop(std_listener, config, desktop_use).await
}

/// Starts the Axum server with an explicit `DesktopUseHost` (used by tests to mount `MockDesktopHost`).
pub async fn start_on_listener_with_desktop(
    std_listener: std::net::TcpListener,
    config: ServerConfig,
    desktop_use: Arc<dyn orlo_core::desktop_use::DesktopUseHost>,
) -> io::Result<ServerHandle> {
    let local_addr = std_listener.local_addr()?;
    let listener = tokio::net::TcpListener::from_std(std_listener)?;
    let token = config.access_token.unwrap_or_default().trim().to_string();
    let web_dist_dir = config
        .web_dist_dir
        .unwrap_or_else(|| get_web_dist_dir(&config.data_dir));
    let (events_tx, supervisor) = match config.supervisor {
        Some(sup) => (sup.events_sender(), sup),
        None => {
            let (tx, _) = broadcast::channel(256);
            let sup = SupervisorManager::new(config.data_dir.clone(), tx.clone());
            (tx, sup)
        }
    };
    let browser_rw_token = format!(
        "{}{}",
        orlo_core::embedded_browser::BROWSER_RW_TOKEN_PREFIX,
        uuid::Uuid::new_v4().simple()
    );
    let browser_ro_token = format!(
        "{}{}",
        orlo_core::embedded_browser::BROWSER_RO_TOKEN_PREFIX,
        uuid::Uuid::new_v4().simple()
    );
    let desktop_rw_token = format!(
        "{}{}",
        orlo_core::desktop_use::DESKTOP_RW_TOKEN_PREFIX,
        uuid::Uuid::new_v4().simple()
    );
    let desktop_ro_token = format!(
        "{}{}",
        orlo_core::desktop_use::DESKTOP_RO_TOKEN_PREFIX,
        uuid::Uuid::new_v4().simple()
    );
    supervisor
        .set_api_endpoint(format!("http://{}", local_addr), token.clone())
        .await;
    supervisor
        .set_browser_tokens(browser_rw_token.clone(), browser_ro_token.clone())
        .await;
    supervisor
        .set_desktop_tokens(desktop_rw_token.clone(), desktop_ro_token.clone())
        .await;
    let started_at_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let swarm = Arc::new(SwarmEngine::new());
    let orchestrator = OrchestratorManager::new_with_swarm(
        config.data_dir.clone(),
        Arc::clone(&supervisor),
        Arc::clone(&swarm),
    );
    // Wire deterministic PostTurn Hooks & real runtime `auto_review_on_diff` into SupervisorManager
    {
        let hook_dir = config.data_dir.clone();
        let hook_sup = Arc::clone(&supervisor);
        let hook_orch = Arc::clone(&orchestrator);
        supervisor
            .set_post_turn_hook(Arc::new(move |ctx| {
                let d = hook_dir.clone();
                let s = Arc::clone(&hook_sup);
                let o = Arc::clone(&hook_orch);
                Box::pin(async move {
                    let _ = orlo_core::hooks::run_post_turn_hooks(&d, &s, &o, ctx).await;
                })
            }))
            .await;
    }
    let copilot = StudioCopilotManager::new(config.data_dir.clone());
    let copilot_shutdown = Arc::clone(&copilot);
    let notifier = Arc::new(NotifierManager::new(config.data_dir.clone()));
    let bg_tasks = orlo_core::background_tasks::BackgroundTaskManager::new(
        config.data_dir.clone(),
        events_tx.clone(),
    );
    let updater = orlo_core::updater::UpdateManager::new(
        config.data_dir.clone(),
        events_tx.clone(),
    );
    supervisor.set_bg_tasks(Arc::clone(&bg_tasks));
    let engine = RunEngine::new(
        config.data_dir.clone(),
        Arc::clone(&supervisor),
        Arc::clone(&swarm),
        events_tx.clone(),
    );
    let bots_mgr = BotManager::new(
        config.data_dir.clone(),
        Arc::clone(&engine),
        Arc::clone(&supervisor),
        Arc::clone(&notifier),
        events_tx.clone(),
    );

    let state = AppState {
        data_dir: config.data_dir.clone(),
        web_dist_dir,
        access_token: token.clone(),
        browser_rw_token: browser_rw_token.clone(),
        browser_ro_token: browser_ro_token.clone(),
        desktop_rw_token: desktop_rw_token.clone(),
        desktop_ro_token: desktop_ro_token.clone(),
        local_port: local_addr.port(),
        remote_listener_only: false,
        remote_listener: Arc::new(tokio::sync::Mutex::new(None)),
        upstream: config.upstream,
        http_client: reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new()),
        events_tx: events_tx.clone(),
        started_at_unix,
        started_instant: Instant::now(),
        acp_manager: config
            .acp_manager
            .unwrap_or_else(|| Arc::new(NativeAcpManager::new())),
        supervisor,
        engine,
        swarm,
        bots: Arc::clone(&bots_mgr),
        orchestrator,
        copilot,
        notifier,
        plugin_probes: Arc::new(PluginProbeManager::new()),
        plugin_bridges: Arc::new(mcp::PluginBridgePool::new()),
        pty: orlo_core::pty::PtyManager::new(config.data_dir.clone()),
        bg_tasks,
        updater: Arc::clone(&updater),
        usage_registry: Arc::new(UsageQuotaRegistry::new_with_auto_discover(
            config.data_dir.clone(),
            !cfg!(test),
        )),
        cli_probe_cache: Arc::new(StdMutex::new(None)),
        embedded_browser: config.embedded_browser,
        desktop_use,
        preview_assets: Arc::new(StdMutex::new(crate::state::PreviewAssetRegistry::default())),
    };

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    // Background sentinel Bot scheduler loop (cron, file_watch, git_watch).
    tokio::spawn(Arc::clone(&bots_mgr).run_loop(shutdown_tx.subscribe(), 5));

    // R4: Non-intrusive scheduled silent memory extraction background loop.
    let mut silent_shutdown_rx = shutdown_tx.subscribe();
    let silent_dir = config.data_dir.clone();
    let silent_sup = Arc::clone(&state.supervisor);
    let silent_tx = events_tx.clone();
    tokio::spawn(async move {
        let mut last_attempt = Instant::now();
        let mut last_daily_slot: Option<String> = None;
        let mut ticker = tokio::time::interval(Duration::from_secs(10));
        // Consume immediate t=0 tick so startup stays completely idle
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = silent_shutdown_rx.changed() => {
                    if *silent_shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    let cfg = settings::load_memory_extraction_config(&silent_dir);
                    let enabled = cfg.get("silent_enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                    if !enabled {
                        continue;
                    }
                    let schedule_mode = cfg
                        .get("schedule_mode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("interval");
                    if schedule_mode == "daily" {
                        let daily_time = settings::normalize_daily_time(
                            cfg.get("daily_time").and_then(|v| v.as_str()).unwrap_or("22:00"),
                        );
                        let now_unix = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs() as i64;
                        let local_offset = orlo_core::bots::local_utc_offset_secs();
                        let (ly, lmon, ldom, _, _, _, _) =
                            settings::utc_ymdhms_weekday_from_unix_secs(now_unix + local_offset);
                        let slot_key = format!("{:04}-{:02}-{:02}@{}", ly, lmon, ldom, daily_time);
                        if last_daily_slot.as_deref() == Some(slot_key.as_str()) {
                            continue;
                        }
                        let st = memory::load_silent_extract_status(&silent_dir);
                        if !memory::should_run_daily_extract(now_unix, local_offset, &daily_time, st.last_run_at) {
                            continue;
                        }
                        last_daily_slot = Some(slot_key);
                    } else {
                        let interval_sec = cfg
                            .get("interval_sec")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(300)
                            .clamp(10, 604_800);
                        if last_attempt.elapsed() < Duration::from_secs(interval_sec) {
                            continue;
                        }
                        last_attempt = Instant::now();
                    }
                    let res = memory::run_silent_extraction_tick(
                        &silent_dir,
                        &silent_sup,
                        "scheduler",
                        false,
                        None,
                    )
                    .await;
                    let added = res.get("added_count").and_then(|v| v.as_u64()).unwrap_or(0);
                    if added > 0 {
                        let _ = silent_tx.send(json!({
                            "type": "memory_silent_extracted",
                            "payload": {
                                "added_count": added,
                                "sessions_scanned": res.get("sessions_scanned").cloned().unwrap_or(json!(0)),
                                "sessions_extracted": res.get("sessions_extracted").cloned().unwrap_or(json!(0)),
                                "last_run_at": res.get("last_run_at").cloned().unwrap_or(Value::Null),
                                "trigger": "scheduler",
                            }
                        }));
                    }
                }
            }
        }
    });

    // Cross-process SQLite `PRAGMA data_version` watcher -> broadcasts `external_db_changed` on SSE.
    let mut watch_shutdown_rx = shutdown_tx.subscribe();
    let watch_dir = config.data_dir.clone();
    let watch_tx = events_tx.clone();
    tokio::spawn(async move {
        let mut watcher = DbVersionWatcher::new(&watch_dir);
        let mut interval = tokio::time::interval(Duration::from_millis(1200));
        loop {
            tokio::select! {
                _ = watch_shutdown_rx.changed() => {
                    if *watch_shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    if let Some(ver) = watcher.poll_changed() {
                        let _ = watch_tx.send(json!({
                            "type": "external_db_changed",
                            "source": "rust_sqlite_watcher",
                            "data_version": ver,
                        }));
                    }
                }
            }
        }
    });

    // Periodic Resource Lifecycle Reaper: bounds memory and reclaims idle ACP/Bridge/Swarm resources.
    if !cfg!(test) && !orlo_core::auth::is_test_mode(&config.data_dir) {
        let warm_dir = config.data_dir.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(350)).await;
            let _ = orlo_core::auth::list_auth_providers_cached(&warm_dir, false).await;
            let skills_dir = warm_dir.clone();
            let _ = tokio::task::spawn_blocking(move || orlo_core::skills::discover_skills(&skills_dir)).await;
        });

        // Background GitHub Releases update checker & optional auto-downloader
        tokio::spawn(Arc::clone(&updater).run_background_loop(shutdown_tx.subscribe()));
    }

    let mut reaper_shutdown_rx = shutdown_tx.subscribe();
    let reaper_sup = Arc::clone(&state.supervisor);
    let reaper_orch = Arc::clone(&state.orchestrator);
    let reaper_cop = Arc::clone(&state.copilot);
    let reaper_bridges = Arc::clone(&state.plugin_bridges);
    let reaper_pty = Arc::clone(&state.pty);
    let reaper_swarm = Arc::clone(&state.swarm);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        ticker.tick().await; // skip t=0
        let mut last_trim = Instant::now();
        loop {
            tokio::select! {
                _ = reaper_shutdown_rx.changed() => {
                    if *reaper_shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    let warm_r = reaper_orch
                        .reap_idle_warm_workers(Duration::from_secs(5 * 60))
                        .await;
                    let sup_r = reaper_sup
                        .reap_idle_resources(
                            Duration::from_secs(15 * 60),
                            Duration::from_secs(10 * 60),
                        )
                        .await;
                    let cop_r = reaper_cop
                        .reap_idle_sessions(Duration::from_secs(15 * 60))
                        .await;
                    let br_r = reaper_bridges
                        .reap_idle_workers(Duration::from_secs(10 * 60))
                        .await;
                    let pty_r = reaper_pty
                        .reap_idle(Duration::from_secs(15 * 60), Duration::from_secs(20))
                        .await;
                    let sw_r = reaper_swarm.prune_stale_runs(32);

                    let total_reaped = warm_r + sup_r.sessions_reaped + sup_r.pools_reaped + cop_r + br_r + pty_r + sw_r;
                    let is_quiet = reaper_sup.active_session_count() == 0 && reaper_cop.active_session_count() == 0;
                    if total_reaped > 0 || (is_quiet && last_trim.elapsed() >= Duration::from_secs(5 * 60)) {
                        last_trim = Instant::now();
                        let _ = tokio::task::spawn_blocking(|| services::trim_all_processes(None)).await;
                    }
                }
            }
        }
    });

    // E3: If user explicitly opted in to LAN/Tailscale remote mobile-inbox, bring up secondary listener
    {
        let dir = state.data_dir.clone();
        let initial_remote_cfg =
            tokio::task::spawn_blocking(move || orlo_core::remote_access::load_remote_access_config(&dir))
                .await
                .unwrap_or_default();
        if initial_remote_cfg.enabled && initial_remote_cfg.bind_mode != "loopback" {
            let _ = crate::routes::remote::reconcile_remote_listener(&state, &initial_remote_cfg).await;
        }
    }

    let bridges_shutdown = Arc::clone(&state.plugin_bridges);
    let pty_shutdown = Arc::clone(&state.pty);
    let orch_shutdown = Arc::clone(&state.orchestrator);
    let remote_shutdown_state = state.clone();
    let app = build_router(state);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                while !*shutdown_rx.borrow() {
                    if shutdown_rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
        crate::routes::remote::stop_remote_listener(&remote_shutdown_state).await;
        pty_shutdown.shutdown_all().await;
        let _ = orch_shutdown.reap_idle_warm_workers(Duration::ZERO).await;
        copilot_shutdown.shutdown_all().await;
        bridges_shutdown.shutdown_all().await;
    });

    Ok(ServerHandle {
        local_addr,
        token,
        browser_rw_token,
        browser_ro_token,
        desktop_rw_token,
        desktop_ro_token,
        shutdown_tx,
        task,
    })
}

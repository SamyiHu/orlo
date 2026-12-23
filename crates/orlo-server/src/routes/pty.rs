//! E5: Lazy On-Demand ConPTY Terminal HTTP + SSE routes.

use crate::state::{structured_error, AppState};
use orlo_core::pty::{PtyError, SpawnPtyOpts};
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::stream;
use serde::Deserialize;
use serde_json::json;
use std::convert::Infallible;
use std::time::Duration;

fn pty_err_resp(err: PtyError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    structured_error(status, err.code, err.message)
}

pub(crate) async fn api_pty_list(State(state): State<AppState>) -> Response {
    let sessions = state.pty.list_sessions().await;
    Json(json!({ "sessions": sessions })).into_response()
}

pub(crate) async fn api_pty_spawn(
    State(state): State<AppState>,
    body_opt: Option<Json<SpawnPtyOpts>>,
) -> Response {
    let opts = body_opt.map(|Json(b)| b).unwrap_or_default();
    match state.pty.spawn_session(opts).await {
        Ok(info) => Json(json!({ "ok": true, "session": info })).into_response(),
        Err(e) => pty_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct PtyInputBody {
    data: String,
}

pub(crate) async fn api_pty_input(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<PtyInputBody>,
) -> Response {
    match state.pty.write_input(&session_id, &body.data).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => pty_err_resp(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct PtyResizeBody {
    cols: u16,
    rows: u16,
}

pub(crate) async fn api_pty_resize(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
    Json(body): Json<PtyResizeBody>,
) -> Response {
    match state.pty.resize(&session_id, body.cols, body.rows).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => pty_err_resp(e),
    }
}

pub(crate) async fn api_pty_kill(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    match state.pty.kill_session(&session_id).await {
        Ok(killed) => Json(json!({ "ok": true, "killed": killed })).into_response(),
        Err(e) => pty_err_resp(e),
    }
}

pub(crate) async fn api_pty_stream(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let (info, initial_b64, rx, guard) = match state.pty.subscribe(&session_id).await {
        Ok(v) => v,
        Err(e) => return pty_err_resp(e),
    };

    let init_payload = json!({
        "type": "ready",
        "session": info,
        "initial_b64": initial_b64,
    })
    .to_string();

    let s = stream::unfold(
        (Some(init_payload), rx, guard),
        |(mut init, mut rx, guard)| async move {
            if let Some(first) = init.take() {
                return Some((Ok::<Event, Infallible>(Event::default().data(first)), (None, rx, guard)));
            }
            loop {
                match rx.recv().await {
                    Ok(ev) => {
                        let data = ev.to_string();
                        return Some((Ok::<Event, Infallible>(Event::default().data(data)), (None, rx, guard)));
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
                }
            }
        },
    );

    Sse::new(s)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response()
}

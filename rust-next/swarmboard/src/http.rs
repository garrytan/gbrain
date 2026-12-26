//! MCP over HTTP on this machine only. Another machine reaches it through a
//! private tunnel such as `tailscale serve`, never directly.

use crate::mcp::{PROTOCOLS, answer, explain, rpc_error};
use crate::signin::SignIn;
use crate::store::{Failure, Store};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const MAX_REQUEST_BYTES: usize = 256 * 1024;
const CLEAN_UP_EVERY: Duration = Duration::from_secs(600);

struct Board {
    store: Arc<Store>,
    sign_in: Box<dyn SignIn>,
    hosts: Vec<String>,
}

/// `hosts` are the names callers may use besides this machine's own.
pub fn router(store: Arc<Store>, sign_in: Box<dyn SignIn>, hosts: Vec<String>) -> Router {
    let board = Arc::new(Board {
        store,
        sign_in,
        hosts,
    });
    Router::new()
        .route("/mcp", post(mcp))
        .route(
            "/health",
            get(|| async { json_response(StatusCode::OK, &json!({ "ok": true })) }),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(board)
}

pub async fn clean_up(store: Arc<Store>) {
    loop {
        let shared = Arc::clone(&store);
        match tokio::task::spawn_blocking(move || shared.delete_expired()).await {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => eprintln!("clean_up {error}"),
            Err(error) => eprintln!("clean_up {error}"),
        }
        tokio::time::sleep(CLEAN_UP_EVERY).await;
    }
}

async fn mcp(State(board): State<Arc<Board>>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(reason) = check_door(&board.hosts, &headers) {
        return json_response(StatusCode::FORBIDDEN, &json!({ "code": reason }));
    }
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let shared = Arc::clone(&board);
    let signed_in = tokio::task::spawn_blocking(move || {
        let caller = shared.sign_in.identify(authorization.as_deref())?;
        Ok::<_, Failure>((caller, shared.store.login_name(caller)?))
    })
    .await
    .expect("sign-in panicked");
    let (caller, name) = match signed_in {
        Ok(found) => found,
        Err(failure) => {
            let status = match failure {
                Failure::Refused(_) => StatusCode::UNAUTHORIZED,
                Failure::Broken(_) => StatusCode::INTERNAL_SERVER_ERROR,
            };
            let mut response = json_response(status, &explain(&failure));
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                header::HeaderValue::from_static("Bearer"),
            );
            return response;
        }
    };
    if let Some(version) = headers.get("mcp-protocol-version")
        && !PROTOCOLS.iter().any(|known| version == known)
    {
        let mut error = rpc_error(&Value::Null, -32022, "Unsupported protocol version");
        error["error"]["data"] = json!({ "supported": PROTOCOLS });
        return json_response(StatusCode::BAD_REQUEST, &error);
    }
    let message: Value = match serde_json::from_slice(&body) {
        Ok(message @ Value::Object(_)) => message,
        Ok(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &rpc_error(&Value::Null, -32600, "Send one JSON-RPC message at a time."),
            );
        }
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &rpc_error(&Value::Null, -32700, "This isn't JSON."),
            );
        }
    };
    let Some(reply) = answer(&board.store, caller, &message).await else {
        return StatusCode::ACCEPTED.into_response();
    };
    log(&name, &message, &reply);
    json_response(StatusCode::OK, &reply)
}

/// Browsers and public tunnels are turned away before the login is looked at.
fn check_door(hosts: &[String], headers: &HeaderMap) -> Result<(), &'static str> {
    if headers.contains_key("tailscale-funnel-request") {
        return Err("public_tunnel_refused");
    }
    if headers.contains_key(header::ORIGIN) {
        return Err("browser_refused");
    }
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    if ["127.0.0.1", "[::1]", "localhost"].contains(&name)
        || hosts.iter().any(|known| known == name)
    {
        Ok(())
    } else {
        Err("unknown_host")
    }
}

/// Who called what and how it ended; never what a message says.
fn log(name: &str, message: &Value, reply: &Value) {
    if message["method"] != "tools/call" {
        return;
    }
    let verb = message["params"]["name"].as_str().unwrap_or("?");
    let content = &reply["result"]["structuredContent"];
    let ended = if reply["result"]["isError"] == false {
        "ok"
    } else {
        content["code"].as_str().unwrap_or("refused")
    };
    let thread = content["thread"]
        .as_str()
        .or_else(|| content["job"].as_str())
        .unwrap_or("-");
    let at = crate::time::utc(crate::time::now_ms());
    eprintln!("{at} {name} {verb} {ended} {thread}");
}

fn json_response(status: StatusCode, body: &Value) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.to_string(),
    )
        .into_response()
}

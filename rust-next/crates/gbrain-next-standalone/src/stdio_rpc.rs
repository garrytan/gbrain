//! Pure-std newline-delimited JSON-RPC 2.0 / MCP stdio server bound immutably
//! to `HandleTrustCeiling::RemoteOnly` with server-side caller-access binding.
//!
//! Zero Bun, zero Node, zero Tokio runtime overhead.

use std::io::{self, BufRead, Read, Write};

use gbrain_next_domain::{
    CallerAccess, HandleTrustCeiling, KernelError, NativeCounters, WireCallerAccess, WireEnvelope,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{KernelConfig, StandaloneKernel, safe_redact_inert};

/// MCP protocol version advertised during initialize.
pub const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

/// Hard upper bound on a single JSON-RPC stdio line (1 MiB) to prevent memory exhaustion.
pub const MAX_STDIO_LINE_BYTES: usize = 1024 * 1024;

/// Explicit read-only MCP tool allowlist enforced on both `tools/call` and `gbrain/execute`.
const ALLOWED_REMOTE_MCP_OPS: &[&str] = &[
    "abi_info",
    "doctor",
    "stats_native_counters",
    "ping",
    "check_access",
    "salience_scan",
    "evaluate_facts",
    "exhaustive_set_query",
];

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    jsonrpc: String,
    #[serde(default, deserialize_with = "deserialize_present_id")]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn deserialize_present_id<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Value::deserialize(deserializer).map(Some)
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcErrorObj>,
}

#[derive(Debug, Serialize)]
struct JsonRpcErrorObj {
    code: i32,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

/// Stdio JSON-RPC 2.0 / MCP server enforcing `HandleTrustCeiling::RemoteOnly`
/// and server-bound `WireCallerAccess` (never trusting client-asserted `caller_access`).
pub struct StdioRpcServer {
    kernel: StandaloneKernel,
    bound_caller: WireCallerAccess,
}

impl StdioRpcServer {
    /// Opens a `StdioRpcServer` immutably bound to `HandleTrustCeiling::RemoteOnly`
    /// with fail-closed anonymous remote caller access.
    pub fn open_remote_only() -> Result<Self, KernelError> {
        Self::open_remote_with_caller(WireCallerAccess::default())
    }

    /// Opens a `StdioRpcServer` bound to `HandleTrustCeiling::RemoteOnly` and a
    /// host-verified `WireCallerAccess` (validated fail-closed at construction).
    pub fn open_remote_with_caller(bound_caller: WireCallerAccess) -> Result<Self, KernelError> {
        // Validate the host-bound caller record fail-closed up front.
        let _ = CallerAccess::from_wire(bound_caller.clone())?;
        let kernel = StandaloneKernel::open(&KernelConfig {
            trust_ceiling: HandleTrustCeiling::RemoteOnly,
            expected_schema_fingerprint: None,
        })?;
        Ok(Self {
            kernel,
            bound_caller,
        })
    }

    /// Wraps an existing `StandaloneKernel`, refusing any handle whose ceiling is not `RemoteOnly`.
    pub fn from_kernel(kernel: StandaloneKernel) -> Result<Self, KernelError> {
        if kernel.trust_ceiling() != HandleTrustCeiling::RemoteOnly {
            return Err(KernelError::UnauthorizedScope {
                message: "stdio MCP server requires HandleTrustCeiling::RemoteOnly".to_owned(),
            });
        }
        Ok(Self {
            kernel,
            bound_caller: WireCallerAccess::default(),
        })
    }

    /// Borrows the underlying `RemoteOnly` kernel.
    pub fn kernel(&self) -> &StandaloneKernel {
        &self.kernel
    }

    /// Serves newline-delimited JSON-RPC 2.0 requests from reader to writer until EOF or shutdown.
    pub fn serve<R: BufRead, W: Write>(&self, mut reader: R, mut writer: W) -> io::Result<()> {
        let mut buf = Vec::with_capacity(4096);
        loop {
            buf.clear();
            let mut oversized = false;
            {
                let mut limited = reader.by_ref().take((MAX_STDIO_LINE_BYTES + 1) as u64);
                let n = limited.read_until(b'\n', &mut buf)?;
                if n == 0 {
                    self.kernel.close();
                    break;
                }
                if buf.len() > MAX_STDIO_LINE_BYTES && !buf.ends_with(b"\n") {
                    oversized = true;
                }
            }
            if oversized {
                // Drain remaining bytes of the oversized line until newline or EOF.
                let mut discard = Vec::new();
                loop {
                    discard.clear();
                    let n = reader
                        .by_ref()
                        .take(65536)
                        .read_until(b'\n', &mut discard)?;
                    if n == 0 || discard.ends_with(b"\n") {
                        break;
                    }
                }
                let resp = error_response(
                    Value::Null,
                    -32600,
                    format!("request exceeds {MAX_STDIO_LINE_BYTES}-byte line limit"),
                    None,
                );
                serde_json::to_writer(&mut writer, &resp)?;
                writer.write_all(b"\n")?;
                writer.flush()?;
                continue;
            }

            let Ok(line) = std::str::from_utf8(&buf) else {
                let resp = error_response(
                    Value::Null,
                    -32700,
                    "parse error: request is not valid UTF-8".to_owned(),
                    None,
                );
                serde_json::to_writer(&mut writer, &resp)?;
                writer.write_all(b"\n")?;
                writer.flush()?;
                continue;
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }

            let (response, should_exit) = self.handle_line(trimmed);
            if let Some(resp) = response {
                serde_json::to_writer(&mut writer, &resp)?;
                writer.write_all(b"\n")?;
                writer.flush()?;
            }
            if should_exit {
                break;
            }
        }
        Ok(())
    }

    fn handle_line(&self, line: &str) -> (Option<JsonRpcResponse>, bool) {
        let req: JsonRpcRequest = match serde_json::from_str(line) {
            Ok(req) => req,
            Err(err) => {
                return (
                    Some(error_response(
                        Value::Null,
                        -32700,
                        format!("parse error: {}", safe_redact_inert(&err.to_string())),
                        None,
                    )),
                    false,
                );
            }
        };

        if let Some(ref raw_id) = req.id
            && !matches!(raw_id, Value::Null | Value::Number(_) | Value::String(_))
        {
            return (
                Some(error_response(
                    Value::Null,
                    -32600,
                    "invalid JSON-RPC request id; expected string, number, or null".to_owned(),
                    None,
                )),
                false,
            );
        }

        if req.jsonrpc != "2.0" {
            return (
                req.id.map(|id| {
                    error_response(
                        id,
                        -32600,
                        "invalid JSON-RPC version; expected 2.0".to_owned(),
                        None,
                    )
                }),
                false,
            );
        }

        if req.method == "notifications/initialized" && req.id.is_none() {
            return (None, false);
        }

        let Some(id) = req.id else {
            return (None, false);
        };

        if req.method == "shutdown" {
            self.kernel.close();
            return (Some(ok_response(id, json!({ "closed": true }))), true);
        }

        if self.kernel.is_poisoned() || self.kernel.is_closed() {
            return (
                Some(error_response(
                    id,
                    -32000,
                    if self.kernel.is_poisoned() {
                        "kernel handle is poisoned; close and reopen".to_owned()
                    } else {
                        "kernel handle is closed".to_owned()
                    },
                    None,
                )),
                false,
            );
        }

        match req.method.as_str() {
            "initialize" => match self.kernel.abi_info() {
                Ok(abi) => {
                    let res = json!({
                        "protocolVersion": MCP_PROTOCOL_VERSION,
                        "capabilities": { "tools": {} },
                        "serverInfo": {
                            "name": "gbrain-next",
                            "version": env!("CARGO_PKG_VERSION"),
                        },
                        "gbrain_abi": abi,
                    });
                    (Some(ok_response(id, res)), false)
                }
                Err(err) => (
                    Some(error_response(
                        id,
                        -32000,
                        safe_redact_inert(&err.to_string()),
                        None,
                    )),
                    false,
                ),
            },
            "ping" => (Some(ok_response(id, json!({}))), false),
            "tools/list" => (
                Some(ok_response(id, json!({ "tools": mcp_tool_descriptors() }))),
                false,
            ),
            "tools/call" => (Some(self.handle_tools_call(id, &req.params)), false),
            "gbrain/execute" => (Some(self.handle_gbrain_execute(id, &req.params)), false),
            other => (
                Some(error_response(
                    id,
                    -32601,
                    format!("method not found: {}", safe_redact_inert(other)),
                    None,
                )),
                false,
            ),
        }
    }

    fn handle_gbrain_execute(&self, id: Value, params: &Value) -> JsonRpcResponse {
        let Some(obj) = params.as_object() else {
            return error_response(
                id,
                -32602,
                "gbrain/execute params must be a JSON object".to_owned(),
                None,
            );
        };
        let Some(op) = obj.get("op").and_then(Value::as_str) else {
            return error_response(
                id,
                -32602,
                "gbrain/execute requires string 'op'".to_owned(),
                None,
            );
        };
        if !ALLOWED_REMOTE_MCP_OPS.contains(&op) {
            NativeCounters::record_invocation();
            NativeCounters::record_scope_refusal();
            return error_response(
                id,
                -32601,
                format!(
                    "operation not permitted on RemoteOnly MCP: {}",
                    safe_redact_inert(op)
                ),
                None,
            );
        }
        if let Some(op_params) = obj.get("params")
            && client_supplied_caller_access(op_params)
        {
            NativeCounters::record_invocation();
            NativeCounters::record_scope_refusal();
            return error_response(
                id,
                -32001,
                "permission_denied: client-supplied scope.caller_access is forbidden on untrusted stdio MCP".to_owned(),
                None,
            );
        }

        let cmd_json = match serde_json::to_string(params) {
            Ok(s) => s,
            Err(e) => {
                return error_response(id, -32602, safe_redact_inert(&e.to_string()), None);
            }
        };
        let raw_bytes = self
            .kernel
            .execute_json_with_bound_caller(&cmd_json, &self.bound_caller);
        let val: Value = serde_json::from_slice(&raw_bytes)
            .unwrap_or_else(|_| json!({ "ok": false, "message": "serialization error" }));
        ok_response(id, val)
    }

    fn handle_tools_call(&self, id: Value, params: &Value) -> JsonRpcResponse {
        let Some(obj) = params.as_object() else {
            return error_response(
                id,
                -32602,
                "tools/call params must be a JSON object".to_owned(),
                None,
            );
        };
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            return error_response(
                id,
                -32602,
                "tools/call requires string 'name'".to_owned(),
                None,
            );
        };
        if !ALLOWED_REMOTE_MCP_OPS.contains(&name) {
            NativeCounters::record_invocation();
            NativeCounters::record_scope_refusal();
            return error_response(
                id,
                -32601,
                format!(
                    "tool not found or not permitted on RemoteOnly MCP: {}",
                    safe_redact_inert(name)
                ),
                None,
            );
        }
        let arguments = match obj.get("arguments") {
            None | Some(Value::Null) => json!({}),
            Some(val) => val.clone(),
        };
        if client_supplied_caller_access(&arguments) {
            NativeCounters::record_invocation();
            NativeCounters::record_scope_refusal();
            return error_response(
                id,
                -32001,
                "permission_denied: client-supplied scope.caller_access is forbidden on untrusted stdio MCP".to_owned(),
                None,
            );
        }

        let cmd_json = match serde_json::to_string(&json!({ "op": name, "params": arguments })) {
            Ok(s) => s,
            Err(e) => {
                return error_response(id, -32602, safe_redact_inert(&e.to_string()), None);
            }
        };

        let raw_bytes = self
            .kernel
            .execute_json_with_bound_caller(&cmd_json, &self.bound_caller);
        let text = String::from_utf8(raw_bytes)
            .unwrap_or_else(|_| r#"{"ok":false,"message":"invalid utf8"}"#.to_owned());
        let is_error = matches!(
            serde_json::from_str::<WireEnvelope>(&text),
            Ok(WireEnvelope::Error(_)) | Err(_)
        );

        ok_response(
            id,
            json!({
                "content": [{ "type": "text", "text": text }],
                "isError": is_error,
            }),
        )
    }
}

fn client_supplied_caller_access(args: &Value) -> bool {
    args.as_object()
        .and_then(|o| o.get("scope"))
        .and_then(Value::as_object)
        .is_some_and(|scope| scope.contains_key("caller_access"))
}

fn ok_response(id: Value, result: Value) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: Some(result),
        error: None,
    }
}

fn error_response(id: Value, code: i32, message: String, data: Option<Value>) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(JsonRpcErrorObj {
            code,
            message,
            data,
        }),
    }
}

fn tool_descriptor(name: &str, description: &str, input_schema: &Value) -> Value {
    json!({ "name": name, "description": description, "inputSchema": input_schema })
}

fn mcp_tool_descriptors() -> Vec<Value> {
    let empty_obj = json!({ "type": "object", "properties": {}, "additionalProperties": false });
    vec![
        tool_descriptor(
            "abi_info",
            "Return gbrain-next ABI metadata, schemars FNV-1a digest, vector spaces, and native AtomicU64 counters.",
            &empty_obj,
        ),
        tool_descriptor(
            "doctor",
            "Run standalone M0 self-diagnostics (schema fingerprint, fail-closed defaults, ceiling, redaction).",
            &empty_obj,
        ),
        tool_descriptor(
            "stats_native_counters",
            "Read non-spoofable process-wide AtomicU64 native execution counters (W1).",
            &empty_obj,
        ),
        tool_descriptor(
            "ping",
            "Round-trip echo proving native Rust execution.",
            &json!({ "type": "object", "properties": { "echo": { "type": "string" } }, "required": ["echo"], "additionalProperties": false }),
        ),
        tool_descriptor(
            "check_access",
            "Evaluate the exhaustive 19-field CallerAccess fail-closed privacy lattice under RemoteOnly ceiling.",
            &json!({ "type": "object", "properties": { "scope": { "type": "object" }, "target_source": { "type": "string" }, "target_slug": { "type": "string" }, "acl_ref": { "type": "integer", "minimum": 0 } }, "required": ["scope", "target_source", "target_slug", "acl_ref"], "additionalProperties": false }),
        ),
        tool_descriptor(
            "salience_scan",
            "Evaluate TIM-37 briefing exclusion and deterministic salience scoring under RemoteOnly ceiling.",
            &json!({ "type": "object", "properties": { "scope": { "type": "object" }, "as_of_us": { "type": "integer" }, "slug_prefix": { "type": ["string", "null"] }, "limit": { "type": "integer", "minimum": 1, "maximum": 500 } }, "required": ["scope", "as_of_us", "limit"], "additionalProperties": false }),
        ),
        tool_descriptor(
            "evaluate_facts",
            "Evaluate active facts with supersession DAG, withdrawal fence, NULL valid-time, W32 ties, and W186 Unicode alias resolution.",
            &json!({ "type": "object", "properties": { "scope": { "type": "object" }, "as_of_us": { "type": "integer" }, "query_aliases": { "type": "array", "items": { "type": "string" } } }, "required": ["scope", "as_of_us"], "additionalProperties": false }),
        ),
        tool_descriptor(
            "exhaustive_set_query",
            "Run a two-axis completeness set query distinguishing structured_index_complete, originating_corpus_complete, ExactZero, and Unknown.",
            &json!({ "type": "object", "properties": { "scope": { "type": "object" }, "as_of_us": { "type": "integer" }, "universe": { "type": "string" } }, "required": ["scope", "as_of_us", "universe"], "additionalProperties": false }),
        ),
    ]
}

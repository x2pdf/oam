//! Built-in local MCP (Model Context Protocol) Streamable HTTP server for OAM Desktop.
//!
//! Security model:
//! - Listens exclusively on loopback (`127.0.0.1:<port>`), disabled by default.
//! - Rejects browser `Origin` headers and non-loopback `Host` headers (anti-CSRF / anti-DNS-rebinding).
//! - Requires `Authorization: Bearer <token>` on every request (constant-time check).
//! - Delegates business logic to the running WebView over Tauri events/commands.
//! - Sandboxes file outputs to `<output_dir>/{pdf,arweave}/<sanitized_filename>`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, UserAttentionType};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex, RwLock};
use tokio::time::{timeout, Duration};

pub const DEFAULT_MCP_PORT: u16 = 18765;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_LOCAL_UPLOAD_BYTES: u64 = 50 * 1024 * 1024; // 50 MB
const TOOL_CALL_TIMEOUT_SECS: u64 = 120;

static REQ_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub endpoint: String,
    pub output_dir: String,
    pub allowed_upload_dirs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolCallEventPayload {
    request_id: String,
    name: String,
    arguments: Value,
}

#[derive(Debug)]
struct ToolCallResponse {
    ok: bool,
    content_json: String,
    error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteOutputResult {
    pub path: String,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadLocalFileResult {
    pub canonical_path: String,
    pub file_name: String,
    pub size: usize,
    pub bytes: Vec<u8>,
}

struct ServerHandle {
    shutdown_tx: oneshot::Sender<()>,
}

struct SharedConfig {
    port: u16,
    token: String,
    output_dir: PathBuf,
    allowed_upload_dirs: Vec<PathBuf>,
}

pub struct McpState {
    config: Arc<RwLock<SharedConfig>>,
    server: Mutex<Option<ServerHandle>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<ToolCallResponse>>>>,
}

impl McpState {
    pub fn new() -> Self {
        let token = generate_token();
        let output_dir = default_output_dir();
        Self {
            config: Arc::new(RwLock::new(SharedConfig {
                port: DEFAULT_MCP_PORT,
                token,
                output_dir,
                allowed_upload_dirs: Vec::new(),
            })),
            server: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

fn default_output_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join("Downloads").join("OAM");
    }
    #[cfg(not(target_os = "windows"))]
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home).join("Downloads").join("OAM");
    }
    std::env::temp_dir().join("OAM")
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    let mut filled = false;
    #[cfg(unix)]
    {
        use std::io::Read as _;
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut bytes).is_ok() {
                filled = true;
            }
        }
    }
    if !filled {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        for chunk in bytes.chunks_mut(8) {
            let state = RandomState::new();
            let mut hasher = state.build_hasher();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            hasher.write_u128(nanos);
            hasher.write_u32(std::process::id());
            let val = hasher.finish().to_le_bytes();
            for (dst, src) in chunk.iter_mut().zip(val.iter()) {
                *dst = *src;
            }
        }
    }
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn sanitize_filename(raw: &str, fallback: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(fallback);
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else if trimmed.len() > 180 {
        trimmed.chars().take(180).collect()
    } else {
        trimmed.to_string()
    }
}

fn unique_target_path(dir: &Path, filename: &str) -> PathBuf {
    let initial = dir.join(filename);
    if !initial.exists() {
        return initial;
    }
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    for idx in 0..100u32 {
        let suffix = if idx == 0 {
            format!("{ts}")
        } else {
            format!("{ts}-{idx}")
        };
        let candidate_name = if ext.is_empty() {
            format!("{stem}-{suffix}")
        } else {
            format!("{stem}-{suffix}.{ext}")
        };
        let candidate = dir.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem}-{ts}.bin"))
}

fn is_allowed_host(host: &str) -> bool {
    let host_lower = host.trim().to_ascii_lowercase();
    let host_only = if host_lower.starts_with('[') {
        host_lower
            .split(']')
            .next()
            .map(|s| format!("{s}]"))
            .unwrap_or_default()
    } else {
        host_lower.split(':').next().unwrap_or("").to_string()
    };
    matches!(host_only.as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

fn build_status(running: bool, cfg: &SharedConfig) -> McpStatus {
    McpStatus {
        running,
        port: cfg.port,
        token: cfg.token.clone(),
        endpoint: format!("http://127.0.0.1:{}/mcp", cfg.port),
        output_dir: cfg.output_dir.to_string_lossy().into_owned(),
        allowed_upload_dirs: cfg
            .allowed_upload_dirs
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
    }
}

fn normalize_upload_dirs(dirs: Vec<String>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for raw in dirs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pb = PathBuf::from(trimmed);
        if !pb.is_absolute() {
            continue;
        }
        let resolved = std::fs::canonicalize(&pb).unwrap_or(pb);
        if !out.contains(&resolved) {
            out.push(resolved);
        }
    }
    out
}

fn is_within_allowed_dirs(canonical_file: &Path, allowed_dirs: &[PathBuf]) -> bool {
    if allowed_dirs.is_empty() {
        return true;
    }
    allowed_dirs.iter().any(|dir| {
        let resolved_dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
        canonical_file.starts_with(&resolved_dir)
    })
}

#[tauri::command]
pub async fn mcp_get_status(state: State<'_, McpState>) -> Result<McpStatus, String> {
    let running = state.server.lock().await.is_some();
    let cfg = state.config.read().await;
    Ok(build_status(running, &cfg))
}

#[tauri::command]
pub async fn mcp_start(
    app: AppHandle,
    state: State<'_, McpState>,
    port: Option<u16>,
    token: Option<String>,
    output_dir: Option<String>,
    allowed_upload_dirs: Option<Vec<String>>,
) -> Result<McpStatus, String> {
    let target_port = port.unwrap_or(DEFAULT_MCP_PORT);
    if target_port < 1024 {
        return Err("Port must be >= 1024".to_string());
    }

    // Stop any previously running server first.
    {
        let mut guard = state.server.lock().await;
        if let Some(handle) = guard.take() {
            let _ = handle.shutdown_tx.send(());
        }
    }

    // Update configuration.
    {
        let mut cfg = state.config.write().await;
        cfg.port = target_port;
        if let Some(t) = token {
            let trimmed = t.trim().to_string();
            if trimmed.len() >= 16 {
                cfg.token = trimmed;
            }
        }
        if let Some(dir) = output_dir {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                cfg.output_dir = PathBuf::from(trimmed);
            }
        }
        if let Some(dirs) = allowed_upload_dirs {
            cfg.allowed_upload_dirs = normalize_upload_dirs(dirs);
        }
    }

    let listener = TcpListener::bind(("127.0.0.1", target_port))
        .await
        .map_err(|e| format!("Failed to bind 127.0.0.1:{target_port}: {e}"))?;

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let config_arc = Arc::clone(&state.config);
    let pending_arc = Arc::clone(&state.pending);
    let app_clone = app.clone();

    tauri::async_runtime::spawn(async move {
        loop {
            if shutdown_rx.try_recv().is_ok() {
                break;
            }
            match timeout(Duration::from_millis(250), listener.accept()).await {
                Ok(Ok((stream, _addr))) => {
                    let cfg = Arc::clone(&config_arc);
                    let pending = Arc::clone(&pending_arc);
                    let app_handle = app_clone.clone();
                    tauri::async_runtime::spawn(async move {
                        handle_connection(stream, app_handle, cfg, pending).await;
                    });
                }
                Ok(Err(e)) => {
                    log::warn!("MCP accept error: {e}");
                }
                Err(_) => {
                    // Periodic wakeup to check shutdown signal.
                }
            }
        }
    });

    {
        let mut guard = state.server.lock().await;
        *guard = Some(ServerHandle { shutdown_tx });
    }

    let cfg = state.config.read().await;
    Ok(build_status(true, &cfg))
}

#[tauri::command]
pub async fn mcp_stop(state: State<'_, McpState>) -> Result<McpStatus, String> {
    {
        let mut guard = state.server.lock().await;
        if let Some(handle) = guard.take() {
            let _ = handle.shutdown_tx.send(());
        }
    }
    // Fail any in-flight tool calls immediately.
    {
        let mut pending = state.pending.lock().await;
        for (_, tx) in pending.drain() {
            let _ = tx.send(ToolCallResponse {
                ok: false,
                content_json: String::new(),
                error_message: Some("MCP server stopped".to_string()),
            });
        }
    }
    let cfg = state.config.read().await;
    Ok(build_status(false, &cfg))
}

#[tauri::command]
pub async fn mcp_regenerate_token(state: State<'_, McpState>) -> Result<McpStatus, String> {
    let running = state.server.lock().await.is_some();
    let mut cfg = state.config.write().await;
    cfg.token = generate_token();
    Ok(build_status(running, &cfg))
}

#[tauri::command]
pub async fn mcp_set_upload_dirs(
    state: State<'_, McpState>,
    dirs: Vec<String>,
) -> Result<McpStatus, String> {
    let running = state.server.lock().await.is_some();
    let mut cfg = state.config.write().await;
    cfg.allowed_upload_dirs = normalize_upload_dirs(dirs);
    Ok(build_status(running, &cfg))
}

#[tauri::command]
pub async fn mcp_respond(
    state: State<'_, McpState>,
    request_id: String,
    ok: bool,
    content_json: String,
    error_message: Option<String>,
) -> Result<(), String> {
    let tx = {
        let mut pending = state.pending.lock().await;
        pending.remove(&request_id)
    };
    if let Some(sender) = tx {
        let _ = sender.send(ToolCallResponse {
            ok,
            content_json,
            error_message,
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn mcp_write_output_file(
    state: State<'_, McpState>,
    subdir: String,
    filename: String,
    bytes: Vec<u8>,
) -> Result<WriteOutputResult, String> {
    let safe_subdir = match subdir.as_str() {
        "pdf" => "pdf",
        "arweave" => "arweave",
        _ => return Err("Invalid output subdir (allowed: pdf, arweave)".to_string()),
    };

    let base_dir = {
        let cfg = state.config.read().await;
        cfg.output_dir.clone()
    };
    let target_dir = base_dir.join(safe_subdir);
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create output directory: {e}"))?;

    let fallback = if safe_subdir == "pdf" {
        "oam-export.pdf"
    } else {
        "arweave-file.bin"
    };
    let safe_name = sanitize_filename(&filename, fallback);
    let target_path = unique_target_path(&target_dir, &safe_name);

    std::fs::write(&target_path, &bytes)
        .map_err(|e| format!("Failed to write output file: {e}"))?;

    Ok(WriteOutputResult {
        path: target_path.to_string_lossy().into_owned(),
        size: bytes.len(),
    })
}

fn is_blocked_upload_path(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    let normalized = lower.replace('\\', "/");
    const BLOCKED_SEGMENTS: &[&str] = &[
        "/.ssh/",
        "/.gnupg/",
        "/.aws/",
        "/.kube/",
        "/.config/gcloud/",
        "/library/keychains/",
        "/etc/shadow",
        "/etc/passwd",
        "/windows/system32/config/",
    ];
    if BLOCKED_SEGMENTS.iter().any(|seg| normalized.contains(seg)) {
        return true;
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        file_name.as_str(),
        "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "authorized_keys"
            | ".env"
            | ".env.local"
            | ".netrc"
            | ".npmrc"
            | "credentials"
    ) || file_name.ends_with(".keychain")
        || file_name.ends_with(".keychain-db")
        || file_name.ends_with(".pem")
        || file_name.ends_with(".p12")
        || file_name.ends_with(".pfx")
}

#[tauri::command]
pub async fn mcp_focus_main_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    }
    Ok(())
}

#[tauri::command]
pub async fn mcp_read_local_file(
    state: State<'_, McpState>,
    path: String,
) -> Result<ReadLocalFileResult, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("File path is required".to_string());
    }
    let raw_path = PathBuf::from(trimmed);
    if !raw_path.is_absolute() {
        return Err("File path must be an absolute path".to_string());
    }
    let canonical = std::fs::canonicalize(&raw_path)
        .map_err(|e| format!("Failed to locate file '{trimmed}': {e}"))?;
    if is_blocked_upload_path(&canonical) {
        return Err("Access to this sensitive file path is blocked by OAM security policy".to_string());
    }
    let allowed_dirs = {
        let cfg = state.config.read().await;
        cfg.allowed_upload_dirs.clone()
    };
    if !is_within_allowed_dirs(&canonical, &allowed_dirs) {
        return Err(
            "File path is outside the allowed upload directories configured in OAM MCP settings"
                .to_string(),
        );
    }
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("Failed to read file metadata: {e}"))?;
    if !meta.is_file() {
        return Err("Target path must be a regular file".to_string());
    }
    if meta.len() == 0 {
        return Err("Target file is empty".to_string());
    }
    if meta.len() > MAX_LOCAL_UPLOAD_BYTES {
        return Err(format!(
            "File exceeds maximum allowed size of {} bytes",
            MAX_LOCAL_UPLOAD_BYTES
        ));
    }
    let bytes = std::fs::read(&canonical)
        .map_err(|e| format!("Failed to read file contents: {e}"))?;
    let file_name = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file.bin")
        .to_string();
    Ok(ReadLocalFileResult {
        canonical_path: canonical.to_string_lossy().into_owned(),
        file_name,
        size: bytes.len(),
        bytes,
    })
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> Result<ParsedHttpRequest, (u16, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut temp = [0u8; 4096];
    let header_end;

    loop {
        let n = timeout(Duration::from_secs(15), stream.read(&mut temp))
            .await
            .map_err(|_| (408, "Request Timeout"))?
            .map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Empty Request"));
        }
        buf.extend_from_slice(&temp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err((431, "Request Header Fields Too Large"));
        }
    }

    let header_str = std::str::from_utf8(&buf[..header_end - 4]).map_err(|_| (400, "Bad Request"))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines.next().ok_or((400, "Bad Request"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or((400, "Bad Request"))?.to_string();
    let raw_target = parts.next().ok_or((400, "Bad Request"))?;
    let path = raw_target.split('?').next().unwrap_or(raw_target).to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_length: usize = match headers.get("content-length") {
        Some(v) => v.parse::<usize>().map_err(|_| (400, "Invalid Content-Length"))?,
        None => 0,
    };
    if content_length > MAX_BODY_BYTES {
        return Err((413, "Payload Too Large"));
    }

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = timeout(Duration::from_secs(15), stream.read(&mut temp))
            .await
            .map_err(|_| (408, "Request Timeout"))?
            .map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&temp[..n]);
        if body.len() > MAX_BODY_BYTES {
            return Err((413, "Payload Too Large"));
        }
    }
    body.truncate(content_length);

    Ok(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: Option<&str>,
    body: &[u8],
) {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(ct) = content_type {
        head.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.shutdown().await;
}

async fn handle_connection(
    mut stream: TcpStream,
    app: AppHandle,
    config: Arc<RwLock<SharedConfig>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<ToolCallResponse>>>>,
) {
    let req = match read_http_request(&mut stream).await {
        Ok(r) => r,
        Err((code, msg)) => {
            write_http_response(&mut stream, code, msg, Some("text/plain"), msg.as_bytes()).await;
            return;
        }
    };

    // Anti-CSRF: reject browser requests carrying an Origin header.
    if req.headers.contains_key("origin") {
        write_http_response(
            &mut stream,
            403,
            "Forbidden",
            Some("application/json"),
            br#"{"error":"Browser Origin header is not allowed"}"#,
        )
        .await;
        return;
    }

    // Anti-DNS-rebinding: Host must be loopback.
    match req.headers.get("host") {
        Some(h) if is_allowed_host(h) => {}
        _ => {
            write_http_response(
                &mut stream,
                403,
                "Forbidden",
                Some("application/json"),
                br#"{"error":"Host must be loopback"}"#,
            )
            .await;
            return;
        }
    }

    // Bearer token check.
    let expected_token = {
        let cfg = config.read().await;
        cfg.token.clone()
    };
    let provided = req
        .headers
        .get("authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or("");
    if !constant_time_eq(provided.as_bytes(), expected_token.as_bytes()) {
        write_http_response(
            &mut stream,
            401,
            "Unauthorized",
            Some("application/json"),
            br#"{"error":"Invalid or missing Bearer token"}"#,
        )
        .await;
        return;
    }

    if req.path == "/health" && req.method == "GET" {
        let payload = json!({
            "ok": true,
            "server": "oam-desktop",
            "version": env!("CARGO_PKG_VERSION"),
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        write_http_response(&mut stream, 200, "OK", Some("application/json"), &bytes).await;
        return;
    }

    if req.path != "/mcp" {
        write_http_response(
            &mut stream,
            404,
            "Not Found",
            Some("application/json"),
            br#"{"error":"Not Found"}"#,
        )
        .await;
        return;
    }

    if req.method != "POST" {
        write_http_response(
            &mut stream,
            405,
            "Method Not Allowed",
            Some("application/json"),
            br#"{"error":"Use POST /mcp"}"#,
        )
        .await;
        return;
    }

    let rpc: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(_) => {
            let err = json_rpc_error(Value::Null, -32700, "Parse error");
            let bytes = serde_json::to_vec(&err).unwrap_or_default();
            write_http_response(&mut stream, 400, "Bad Request", Some("application/json"), &bytes)
                .await;
            return;
        }
    };

    let response = handle_json_rpc(rpc, &app, &pending).await;
    match response {
        Some(val) => {
            let bytes = serde_json::to_vec(&val).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", Some("application/json"), &bytes).await;
        }
        None => {
            write_http_response(&mut stream, 202, "Accepted", None, &[]).await;
        }
    }
}

fn json_rpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn json_rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        },
    })
}

#[derive(Deserialize)]
struct ToolCallParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

async fn handle_json_rpc(
    rpc: Value,
    app: &AppHandle,
    pending: &Arc<Mutex<HashMap<String, oneshot::Sender<ToolCallResponse>>>>,
) -> Option<Value> {
    let id = rpc.get("id").cloned();
    let method = match rpc.get("method").and_then(|v| v.as_str()) {
        Some(m) => m,
        None => {
            return id.map(|req_id| json_rpc_error(req_id, -32600, "Invalid Request"));
        }
    };

    // Notifications (no id) get 202 Accepted.
    let req_id = match id {
        Some(v) => v,
        None => return None,
    };

    match method {
        "initialize" => {
            let client_ver = rpc
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            let negotiated = match client_ver {
                "2024-11-05" | "2025-03-26" => client_ver,
                _ => "2025-03-26",
            };
            Some(json_rpc_ok(
                req_id,
                json!({
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": "oam-desktop",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            ))
        }
        "ping" => Some(json_rpc_ok(req_id, json!({}))),
        "tools/list" => Some(json_rpc_ok(req_id, json!({ "tools": registered_tools() }))),
        "tools/call" => {
            let params_val = rpc.get("params").cloned().unwrap_or(Value::Null);
            let params: ToolCallParams = match serde_json::from_value(params_val) {
                Ok(p) => p,
                Err(e) => {
                    return Some(json_rpc_error(
                        req_id,
                        -32602,
                        &format!("Invalid params: {e}"),
                    ));
                }
            };

            let seq = REQ_SEQ.fetch_add(1, Ordering::Relaxed);
            let request_id = format!("mcp-{seq}");
            let (tx, rx) = oneshot::channel::<ToolCallResponse>();
            {
                let mut map = pending.lock().await;
                map.insert(request_id.clone(), tx);
            }

            let payload = ToolCallEventPayload {
                request_id: request_id.clone(),
                name: params.name,
                arguments: if params.arguments.is_null() {
                    json!({})
                } else {
                    params.arguments
                },
            };

            if let Err(e) = app.emit("mcp:tool-call", payload) {
                let mut map = pending.lock().await;
                map.remove(&request_id);
                return Some(json_rpc_ok(
                    req_id,
                    json!({
                        "content": [{ "type": "text", "text": format!("Failed to dispatch tool to OAM WebView: {e}") }],
                        "isError": true
                    }),
                ));
            }

            match timeout(Duration::from_secs(TOOL_CALL_TIMEOUT_SECS), rx).await {
                Ok(Ok(resp)) => {
                    if resp.ok {
                        Some(json_rpc_ok(
                            req_id,
                            json!({
                                "content": [{ "type": "text", "text": resp.content_json }],
                                "isError": false
                            }),
                        ))
                    } else {
                        let msg = resp
                            .error_message
                            .unwrap_or_else(|| "Tool execution failed".to_string());
                        Some(json_rpc_ok(
                            req_id,
                            json!({
                                "content": [{ "type": "text", "text": msg }],
                                "isError": true
                            }),
                        ))
                    }
                }
                Ok(Err(_)) => Some(json_rpc_ok(
                    req_id,
                    json!({
                        "content": [{ "type": "text", "text": "Tool response channel closed" }],
                        "isError": true
                    }),
                )),
                Err(_) => {
                    let mut map = pending.lock().await;
                    map.remove(&request_id);
                    Some(json_rpc_ok(
                        req_id,
                        json!({
                            "content": [{ "type": "text", "text": "Tool execution timed out" }],
                            "isError": true
                        }),
                    ))
                }
            }
        }
        _ => Some(json_rpc_error(
            req_id,
            -32601,
            &format!("Method not found: {method}"),
        )),
    }
}

fn registered_tools() -> Value {
    json!([
        {
            "name": "get_app_info",
            "description": "Get current OAM desktop profile overview (ETH/AR addresses, subscription/favorite/draft counts, current theme/language/cache summary).",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "get_messages",
            "description": "Fetch OAM messages from local cache or remote chain data sources by tab (square, following, messages, self) or by a specific Ethereum address.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab": {
                        "type": "string",
                        "enum": ["square", "following", "messages", "self"],
                        "description": "Home tab to read from (used when address is not provided)."
                    },
                    "address": {
                        "type": "string",
                        "description": "Optional Ethereum address (0x...) to fetch messages for."
                    },
                    "source": {
                        "type": "string",
                        "enum": ["cache", "remote"],
                        "description": "Whether to read from local SQLite cache (default) or fetch fresh data from remote data sources."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200,
                        "description": "Maximum number of messages to return (default 20)."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "search_messages",
            "description": "Search locally cached messages for the current user or a specified Ethereum address by keyword and optional media types.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search keyword (case-insensitive substring match)."
                    },
                    "address": {
                        "type": "string",
                        "description": "Optional Ethereum address (defaults to current profile address)."
                    },
                    "showSent": {
                        "type": "boolean",
                        "description": "Include sent messages (default true)."
                    },
                    "showReceived": {
                        "type": "boolean",
                        "description": "Include received messages (default true)."
                    },
                    "mediaTypes": {
                        "type": "array",
                        "items": {
                            "type": "string",
                            "enum": ["text", "image", "video", "other"]
                        },
                        "description": "Optional media type filter."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200,
                        "description": "Maximum number of results to return (default 50)."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_transaction",
            "description": "Get a single cached Ethereum transaction by its transaction hash.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "hash": {
                        "type": "string",
                        "description": "Ethereum transaction hash (0x...)."
                    }
                },
                "required": ["hash"],
                "additionalProperties": false
            }
        },
        {
            "name": "list_subscriptions",
            "description": "List all followed addresses (subscriptions) stored in OAM.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "list_arweave_files",
            "description": "List Arweave files uploaded by the current Arweave wallet or a specified Arweave owner address.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "address": {
                        "type": "string",
                        "description": "Optional Arweave owner address (defaults to current AR profile)."
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "Maximum number of files to fetch (default 20)."
                    },
                    "after": {
                        "type": "string",
                        "description": "Optional GraphQL pagination cursor from a previous call."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "download_arweave_file",
            "description": "Download an Arweave file by transaction ID into OAM's sandboxed local output directory (arweave subfolder).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "txId": {
                        "type": "string",
                        "description": "Arweave transaction ID."
                    },
                    "filename": {
                        "type": "string",
                        "description": "Optional output filename (sanitized; defaults to txId with inferred extension)."
                    }
                },
                "required": ["txId"],
                "additionalProperties": false
            }
        },
        {
            "name": "export_messages_pdf",
            "description": "Export OAM messages for an Ethereum address and date range as a vector PDF into OAM's sandboxed local output directory (pdf subfolder). Set decrypt=true to decrypt encrypted messages (requires user approval and payment password inside OAM desktop; password is never passed to AI).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "address": {
                        "type": "string",
                        "description": "Optional Ethereum address (defaults to current profile address)."
                    },
                    "startDate": {
                        "type": "string",
                        "description": "Start date in YYYY-MM-DD format (defaults to 1 year ago)."
                    },
                    "endDate": {
                        "type": "string",
                        "description": "End date in YYYY-MM-DD format (defaults to today)."
                    },
                    "filename": {
                        "type": "string",
                        "description": "Optional output PDF filename."
                    },
                    "decrypt": {
                        "type": "boolean",
                        "description": "Whether to decrypt encrypted OAMP messages (default false). When true, triggers an in-app approval modal where the user enters their payment password."
                    },
                    "waitTimeoutSec": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 90,
                        "description": "When decrypt=true, optional seconds to wait synchronously for user approval before returning pending_approval with taskId (default 0)."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "send_oam_data",
            "description": "Request to send an on-chain OAM message (broadcast, personal encrypted note, P2P encrypted, or unencrypted). Public broadcast uses the black-hole zero address 0x0000000000000000000000000000000000000000 (or omit recipientAddress). NEVER accepts a password: OAM opens an in-app approval modal showing full details and fee estimate where the user enters their payment password directly. Poll get_approval_status(taskId) if pending_approval is returned.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "recipientAddress": {
                        "type": "string",
                        "description": "Recipient Ethereum address (0x...). For public broadcast, omit this field or set it to the black-hole zero address 0x0000000000000000000000000000000000000000. Use own profile address for a personal encrypted note. For P2P or unencrypted private messages, set the intended recipient address."
                    },
                    "text": {
                        "type": "string",
                        "description": "Message text content."
                    },
                    "attachments": {
                        "type": "array",
                        "description": "Optional external/Arweave link attachments.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "href": { "type": "string", "description": "Attachment URL (https://... or arweave URL)." },
                                "mime": { "type": "string", "description": "MIME type, e.g. image/jpeg, application/pdf." },
                                "label": { "type": "string", "description": "Display label / filename." }
                            },
                            "required": ["href", "mime", "label"],
                            "additionalProperties": false
                        }
                    },
                    "encrypt": {
                        "type": "boolean",
                        "description": "Encrypt P2P message for recipient (default false; personal self-notes are always encrypted)."
                    },
                    "recipientPublicKey": {
                        "type": "string",
                        "description": "Optional recipient secp256k1 public key hex (0x04... / 0x02... / 0x03...) when encrypt=true and automatic on-chain lookup is unavailable."
                    },
                    "valueEth": {
                        "type": "string",
                        "description": "Optional ETH transfer amount as decimal string, e.g. '0.001' (default '0')."
                    },
                    "feeLevel": {
                        "type": "string",
                        "enum": ["slow", "normal", "fast"],
                        "description": "Gas fee tier (default 'normal')."
                    },
                    "waitTimeoutSec": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 90,
                        "description": "Optional seconds to wait synchronously for user approval before returning pending_approval with taskId (default 0)."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "upload_arweave_file",
            "description": "Request to upload a local file to Arweave using the configured Arweave wallet. NEVER accepts a password: OAM opens an in-app approval modal showing the full local path, sanitized filename, size, and AR fee quote where the user enters their payment password directly. Poll get_approval_status(taskId) if pending_approval is returned.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filePath": {
                        "type": "string",
                        "description": "Absolute local path to the file to upload."
                    },
                    "note": {
                        "type": "string",
                        "description": "Optional Note tag to attach to the Arweave transaction."
                    },
                    "useOriginalName": {
                        "type": "boolean",
                        "description": "Keep original filename in File-Name tag instead of randomized generic name (default false)."
                    },
                    "keepLocation": {
                        "type": "boolean",
                        "description": "Keep GPS/EXIF location metadata in images/videos (default false; stripped for privacy by default)."
                    },
                    "waitTimeoutSec": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 90,
                        "description": "Optional seconds to wait synchronously for user approval before returning pending_approval with taskId (default 0)."
                    }
                },
                "required": ["filePath"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_approval_status",
            "description": "Check the status and result of a pending or completed user-approval task (send_oam_data, upload_arweave_file, or decrypted export_messages_pdf).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": {
                        "type": "string",
                        "description": "The taskId returned by a write/decrypt MCP tool."
                    }
                },
                "required": ["taskId"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_settings",
            "description": "Read current OAM basic settings (theme mode, font scale, language, global cache enabled, default cache limit, cache stats).",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "set_theme",
            "description": "Update OAM appearance theme mode (light, dark, auto) and/or font scale preset (0.8, 0.9, 1.0, 1.15, 1.3).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "themeMode": {
                        "type": "string",
                        "enum": ["light", "dark", "auto"],
                        "description": "Theme mode to apply."
                    },
                    "fontScale": {
                        "type": "number",
                        "minimum": 0.5,
                        "maximum": 2.0,
                        "description": "Optional font scale factor."
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "set_language",
            "description": "Switch OAM display language between Chinese ('zh') and English ('en').",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "language": {
                        "type": "string",
                        "enum": ["zh", "en"],
                        "description": "Target language code."
                    }
                },
                "required": ["language"],
                "additionalProperties": false
            }
        },
        {
            "name": "set_cache_settings",
            "description": "Update OAM local cache settings (enable/disable global cache and/or adjust default cached transaction limit per address).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "enabled": {
                        "type": "boolean",
                        "description": "Enable or disable global local cache."
                    },
                    "defaultLimit": {
                        "type": "integer",
                        "minimum": 10,
                        "maximum": 100000,
                        "description": "Default maximum number of cached transactions per address."
                    }
                },
                "additionalProperties": false
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_validation_accepts_only_loopback() {
        assert!(is_allowed_host("127.0.0.1"));
        assert!(is_allowed_host("127.0.0.1:18765"));
        assert!(is_allowed_host("localhost:18765"));
        assert!(is_allowed_host("LOCALHOST"));
        assert!(is_allowed_host("[::1]:18765"));
        assert!(!is_allowed_host("evil.com"));
        assert!(!is_allowed_host("127.0.0.1.evil.com"));
        assert!(!is_allowed_host("0.0.0.0:18765"));
    }

    #[test]
    fn sanitize_filename_blocks_path_traversal() {
        assert_eq!(sanitize_filename("../../etc/passwd", "fallback.bin"), "passwd");
        assert_eq!(sanitize_filename("..\\..\\secret.pdf", "fallback.pdf"), "secret.pdf");
        assert_eq!(sanitize_filename("...", "fallback.pdf"), "fallback.pdf");
        assert_eq!(sanitize_filename("report:2026?.pdf", "fallback.pdf"), "report_2026_.pdf");
    }

    #[test]
    fn constant_time_eq_checks_exact_match() {
        assert!(constant_time_eq(b"abc123", b"abc123"));
        assert!(!constant_time_eq(b"abc123", b"abc124"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
    }

    #[test]
    fn blocked_upload_paths_are_rejected() {
        assert!(is_blocked_upload_path(Path::new("/Users/alice/.ssh/id_rsa")));
        assert!(is_blocked_upload_path(Path::new("/Users/alice/project/.env")));
        assert!(is_blocked_upload_path(Path::new("/Users/alice/cert.pem")));
        assert!(is_blocked_upload_path(Path::new("C:\\Users\\alice\\.aws\\credentials")));
        assert!(!is_blocked_upload_path(Path::new("/Users/alice/Documents/photo.jpg")));
    }

    #[test]
    fn upload_dir_whitelist_enforces_directory_boundaries() {
        let allow = vec![PathBuf::from("/tmp/oam-allow")];
        assert!(is_within_allowed_dirs(Path::new("/tmp/oam-allow/photo.jpg"), &allow));
        assert!(is_within_allowed_dirs(Path::new("/tmp/oam-allow/sub/doc.pdf"), &allow));
        assert!(!is_within_allowed_dirs(Path::new("/tmp/oam-allow2/photo.jpg"), &allow));
        assert!(!is_within_allowed_dirs(Path::new("/etc/hosts"), &allow));
        assert!(is_within_allowed_dirs(Path::new("/any/file.txt"), &[]));
    }

    #[test]
    fn registered_tools_list_contains_all_expected_tools() {
        let tools = registered_tools();
        let arr = tools.as_array().expect("tools array");
        assert_eq!(arr.len(), 15);
    }
}

//! Minimal streaming client for the OpenAI-compatible `/v1/responses` endpoint.
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::app::llm::api::{client, normalize_url};

pub struct Request<'a> {
    pub base_url: &'a str,
    pub key: &'a str,
    pub model: &'a str,
    pub effort: &'a str,
    pub instructions: &'a str,
    pub input: Vec<Value>,
    pub has_user_attachments: bool,
    pub tools: Value,
    /// Cap on the reply (reasoning included). Sites that add their own default reservation to the
    /// prompt when checking the context limit then reserve exactly this much.
    pub max_output_tokens: u64,
    /// Sent as `prompt_cache_key` so a conversation's requests reach the same prompt cache.
    pub cache_key: Option<&'a str>,
}

/// Keep the cache group stable for requests that share the same reusable prefix.
/// A conversation id would prevent a new conversation from reusing the same
/// system prompt and core tool definitions. The library id is hashed so the
/// local path never reaches the model provider.
pub fn prompt_cache_key(
    library_id: &str,
    base_url: &str,
    model: &str,
    effort: &str,
    instructions: &str,
    tools: &Value,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"smart-spreadsheet-agent-cache-v2\0");
    for value in [library_id, base_url, model, effort, instructions] {
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
    }
    let tools = serde_json::to_vec(tools).unwrap_or_default();
    hasher.update((tools.len() as u64).to_le_bytes());
    hasher.update(tools);
    // Keep the value below the 64-character limit used by OpenAI-compatible
    // gateways while retaining more than enough hash space for this purpose.
    let digest = hasher.finalize();
    let hex = format!("{:x}", digest);
    format!("sca:{}", &hex[..60])
}

/// Endpoints that rejected `prompt_cache_key` this session; it is no longer sent to them.
static NO_CACHE_KEY: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Optional request fields a site may not know, dropped one at a time when it rejects the request.
const OPTIONAL_FIELDS: [&str; 2] = ["max_output_tokens", "prompt_cache_key"];

/// Which optional field to drop after a 400/422: the one the error names, otherwise the cache
/// key (some gateways reject unknown fields without naming them). None when it is a real error.
fn droppable_field(body: &Value, text: &str) -> Option<&'static str> {
    if context_overflow(text) {
        return None;
    }
    let present = |field: &str| body.get(field).is_some();
    OPTIONAL_FIELDS
        .into_iter()
        .find(|field| present(field) && text.contains(field))
        .or_else(|| present("prompt_cache_key").then_some("prompt_cache_key"))
}

pub struct FunctionCall {
    pub call_id: String,
    pub name: String,
    pub arguments: String,
}

/// Token counts the site reported for one request.
#[derive(Clone, Copy)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    /// Part of `input` served from the site's prompt cache, when the site reports it.
    pub cached: Option<u64>,
}

#[derive(Default)]
pub struct Outcome {
    pub text: String,
    pub calls: Vec<FunctionCall>,
    /// Reasoning items some providers (e.g. DeepSeek thinking mode) require to be sent back.
    pub reasoning: Vec<Value>,
    pub usage: Option<Usage>,
    /// The site stopped the reply early (e.g. output token cap).
    pub truncated: bool,
}

/// Why a request failed, and whether sending it again could help.
pub struct Failure {
    pub message: String,
    /// Network trouble or a busy site: the same request may succeed in a moment.
    pub retry: bool,
    /// The site said the request is longer than the model can take.
    pub too_long: bool,
}

impl Failure {
    fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), retry: false, too_long: false }
    }

    fn retry(message: impl Into<String>) -> Self {
        Self { message: message.into(), retry: true, too_long: false }
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::new(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::new(message)
    }
}

fn parse_usage(value: &Value) -> Option<Usage> {
    let number = |keys: [&str; 2]| keys.iter().find_map(|key| value[*key].as_u64());
    let input = number(["input_tokens", "prompt_tokens"])?;
    let output = number(["output_tokens", "completion_tokens"]).unwrap_or(0);
    let cached = [
        value["input_tokens_details"]["cached_tokens"].as_u64(),
        value["prompt_tokens_details"]["cached_tokens"].as_u64(),
        value["cache_read_input_tokens"].as_u64(),
        value["prompt_cache_hit_tokens"].as_u64(),
        value["cached_tokens"].as_u64(),
        value["billing_usage"]["gemini_usage_metadata"]["cachedContentTokenCount"].as_u64(),
    ]
    .into_iter()
    .flatten()
    .max();
    (input > 0).then_some(Usage { input, output, cached })
}

fn context_overflow(text: &str) -> bool {
    let lower = text.to_lowercase();
    [
        "context_length", "context length", "context window", "maximum context", "too many tokens",
        "prompt is too long", "input is too long", "too long for", "token limit", "tokens exceed",
        "exceeds the maximum", "input token count", "context size", "context limit", "context_size",
        "exceeds the context", "exceed the context", "too large for the model",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// The innermost causes of a connection error, e.g. "connection closed before message completed".
fn network_detail(error: &reqwest::Error) -> String {
    let mut causes = Vec::new();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        let text = cause.to_string();
        if !text.is_empty() && !causes.contains(&text) {
            causes.push(text);
        }
        source = cause.source();
    }
    let detail = if causes.is_empty() { error.to_string() } else { causes.join("；") };
    detail.chars().take(300).collect()
}

pub enum Delta<'a> {
    Text(&'a str),
    Reasoning(&'a str),
}

fn friendly_status(status: u16, body: &str, model: &str, has_user_attachments: bool) -> String {
    let lower = body.to_lowercase();
    let unsupported = lower.contains("not support")
        || lower.contains("unsupported")
        || lower.contains("does not exist")
        || lower.contains("no available")
        || lower.contains("not found")
        || lower.contains("invalid model")
        || lower.contains("model_not_found");
    // Some gateways echo request fields in their errors. Never save or emit those for uploads.
    let detail = if has_user_attachments {
        String::new()
    } else {
        format!("\n（站点返回：{}）", body.chars().take(300).collect::<String>())
    };
    let input_rejected = matches!(status, 400 | 415 | 422 | 500..=599);
    if status == 413 {
        return "模型站点拒绝了过大的请求。请减少附件大小，或新建对话以避免发送近期附件。".into();
    }
    if input_rejected && has_user_attachments && (lower.contains("input_file") || lower.contains("file_data") || lower.contains("pdf")) {
        return format!("模型「{model}」或这个站点未能处理 PDF。请检查文件，或换一个支持 PDF 输入的模型。");
    }
    if input_rejected && (lower.contains("image") || lower.contains("vision") || lower.contains("multimodal")) {
        return format!("模型「{model}」未能处理图片。请在右上角换一个支持图片输入的模型，然后重新发送消息。{detail}");
    }
    match status {
        401 => "Key 无效或已失效，请到「设置」→「AI 与模型」→「渠道设置」里检查这个渠道的 Key。".into(),
        403 => format!("这个 Key 没有权限使用模型「{model}」。请换一个模型或检查 Key 权限。{detail}"),
        404 | 405 => format!(
            "模型「{model}」或这个站点不支持 Responses 接口，Agent 用不了它。请在右上角换一个模型（例如 GPT 系列）。{detail}"
        ),
        429 => "请求太频繁或额度不足，请稍后再试。".into(),
        400 | 422 if unsupported => format!(
            "模型「{model}」不支持 Agent 需要的 Responses 接口或工具调用，请在右上角换一个模型。{detail}"
        ),
        500..=599 if unsupported => format!(
            "模型「{model}」暂时不可用或不支持 Responses 接口，请换一个模型。{detail}"
        ),
        500..=599 => format!("模型站点暂时出错（HTTP {status}），请稍后重试。{detail}"),
        _ => format!("模型请求失败（HTTP {status}）。{detail}"),
    }
}

fn collect_item(item: &Value, outcome: &mut Outcome, text_seen: bool) {
    match item["type"].as_str() {
        Some("function_call") => {
            let call_id = item["call_id"].as_str().unwrap_or_default().to_owned();
            if outcome.calls.iter().any(|call| call.call_id == call_id) {
                return;
            }
            outcome.calls.push(FunctionCall {
                call_id,
                name: item["name"].as_str().unwrap_or_default().to_owned(),
                arguments: item["arguments"].as_str().unwrap_or("{}").to_owned(),
            });
        }
        Some("message") if !text_seen => {
            for part in item["content"].as_array().into_iter().flatten() {
                if let Some(text) = part["text"].as_str() {
                    outcome.text.push_str(text);
                }
            }
        }
        Some("reasoning") => {
            let replayable = item["content"].as_array().is_some_and(|parts| !parts.is_empty())
                || item["encrypted_content"].as_str().is_some_and(|text| !text.is_empty());
            let duplicate = outcome.reasoning.iter().any(|seen| {
                seen == item || (item["id"].is_string() && seen["id"] == item["id"])
            });
            if replayable && !duplicate {
                outcome.reasoning.push(item.clone());
            }
        }
        _ => {}
    }
}

/// POST one request body; connection trouble becomes a retryable failure.
async fn send(url: &str, key: &str, body: &Value) -> Result<reqwest::Response, Failure> {
    client()?
        .post(url)
        .bearer_auth(key)
        .timeout(Duration::from_secs(900))
        .json(body)
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                Failure::new("连接模型站点超时，请检查网络后重试。")
            } else {
                Failure::retry(format!("无法连接模型站点，请检查网络或渠道地址。\n（错误详情：{}）", network_detail(&error)))
            }
        })
}

/// The failure for a non-success HTTP status.
fn rejected(status: u16, text: &str, model: &str, has_user_attachments: bool) -> Failure {
    let message = friendly_status(status, text, model, has_user_attachments);
    let too_long = status == 413 || (matches!(status, 400 | 422 | 500..=599) && context_overflow(text));
    let retry = !too_long && matches!(status, 408 | 429 | 500 | 502 | 503 | 504 | 520..=524);
    Failure { message, retry, too_long }
}

/// Stream one model turn. `on_delta` receives text as it arrives; `cancel` aborts promptly.
pub async fn stream(
    request: Request<'_>,
    cancel: Arc<AtomicBool>,
    mut on_delta: impl FnMut(Delta<'_>),
) -> Result<Outcome, Failure> {
    let mut body = json!({
        "model": request.model,
        "instructions": request.instructions,
        "input": request.input,
        "store": false,
        "stream": true,
        "max_output_tokens": request.max_output_tokens,
    });
    if request.tools.as_array().is_some_and(|tools| !tools.is_empty()) {
        body["tools"] = request.tools;
        body["tool_choice"] = json!("auto");
        body["parallel_tool_calls"] = json!(false);
    }
    if !request.effort.is_empty() && request.effort != "default" {
        body["reasoning"] = json!({"effort": request.effort, "summary": "auto"});
    }
    let url = format!("{}/responses", normalize_url(request.base_url)?);
    if let Some(key) = request.cache_key
        && !NO_CACHE_KEY.lock().is_ok_and(|urls| urls.contains(&url))
    {
        body["prompt_cache_key"] = json!(key);
    }
    let mut response = send(&url, request.key, &body).await?;
    let mut status = response.status().as_u16();
    let mut dropped_cache_key = false;
    // A site that does not know an optional field: send the same request again without it.
    for _ in 0..OPTIONAL_FIELDS.len() {
        if !matches!(status, 400 | 422) {
            break;
        }
        let text = response.text().await.unwrap_or_default();
        let Some(field) = droppable_field(&body, &text) else {
            return Err(rejected(status, &text, request.model, request.has_user_attachments));
        };
        if let Some(fields) = body.as_object_mut() {
            fields.remove(field);
        }
        dropped_cache_key |= field == "prompt_cache_key";
        response = send(&url, request.key, &body).await?;
        status = response.status().as_u16();
    }
    if dropped_cache_key
        && (200..300).contains(&status)
        && let Ok(mut urls) = NO_CACHE_KEY.lock()
    {
        urls.insert(url.clone());
    }
    if !(200..300).contains(&status) {
        let text = response.text().await.unwrap_or_default();
        return Err(rejected(status, &text, request.model, request.has_user_attachments));
    }
    let is_json = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("application/json"));
    let mut outcome = Outcome::default();
    if is_json {
        let value: Value = response.json().await.map_err(|_| Failure::retry("模型返回的内容无法解析"))?;
        for item in value["output"].as_array().into_iter().flatten() {
            collect_item(item, &mut outcome, false);
        }
        outcome.usage = parse_usage(&value["usage"]);
        if !outcome.text.is_empty() {
            on_delta(Delta::Text(&outcome.text.clone()));
        }
        return Ok(outcome);
    }
    let mut stream = response.bytes_stream();
    let mut buffer = Vec::<u8>::new();
    let mut text_seen = false;
    let mut completed = false;
    let mut raw_reasoning = String::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err("已停止".into());
        }
        let chunk = match tokio::time::timeout(Duration::from_millis(300), stream.next()).await {
            Err(_) => continue,
            Ok(None) => break,
            Ok(Some(Err(error))) => {
                return Err(Failure::retry(format!("与模型站点的连接中断了，请重试。\n（错误详情：{}）", network_detail(&error))));
            }
            Ok(Some(Ok(chunk))) => chunk,
        };
        buffer.extend_from_slice(&chunk);
        while let Some(end) = find_event_end(&buffer) {
            let event = buffer.drain(..end).collect::<Vec<_>>();
            let event = String::from_utf8_lossy(&event);
            let data = event
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim_start)
                .collect::<Vec<_>>()
                .join("\n");
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(&data) else { continue };
            match value["type"].as_str().unwrap_or_default() {
                "response.output_text.delta" => {
                    if let Some(delta) = value["delta"].as_str() {
                        text_seen = true;
                        outcome.text.push_str(delta);
                        on_delta(Delta::Text(delta));
                    }
                }
                "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                    if let Some(delta) = value["delta"].as_str() {
                        if value["type"] == "response.reasoning_text.delta" {
                            raw_reasoning.push_str(delta);
                        }
                        on_delta(Delta::Reasoning(delta));
                    }
                }
                "response.output_item.done" => collect_item(&value["item"], &mut outcome, text_seen),
                "response.completed" | "response.incomplete" => {
                    let has_text = text_seen || !outcome.text.is_empty();
                    for item in value["response"]["output"].as_array().into_iter().flatten() {
                        collect_item(item, &mut outcome, has_text);
                    }
                    if value["type"] == "response.incomplete" && outcome.calls.is_empty() {
                        let reason = value["response"]["incomplete_details"]["reason"].as_str().unwrap_or("未知原因");
                        outcome.text.push_str(&format!("\n\n（模型输出被截断：{reason}）"));
                        outcome.truncated = true;
                    }
                    outcome.usage = parse_usage(&value["response"]["usage"]);
                    completed = true;
                }
                "response.failed" | "error" => {
                    let message = value["response"]["error"]["message"]
                        .as_str()
                        .or(value["error"]["message"].as_str())
                        .or(value["message"].as_str())
                        .unwrap_or("未知错误");
                    let lower = message.to_lowercase();
                    let busy = ["overloaded", "rate limit", "temporarily", "try again", "unavailable", "timeout"]
                        .iter()
                        .any(|needle| lower.contains(needle));
                    let too_long = context_overflow(message);
                    return Err(Failure {
                        message: friendly_status(500, message, request.model, request.has_user_attachments)
                            .replace("模型站点暂时出错（HTTP 500）", "模型返回了错误"),
                        retry: busy && !too_long,
                        too_long,
                    });
                }
                _ => {}
            }
        }
    }
    if !completed && outcome.text.is_empty() && outcome.calls.is_empty() {
        return Err(Failure::retry(format!(
            "模型「{}」没有返回任何内容。它可能不支持 Responses 接口，请换一个模型再试。",
            request.model
        )));
    }
    if outcome.reasoning.is_empty() && !raw_reasoning.trim().is_empty() {
        outcome.reasoning.push(json!({
            "type": "reasoning",
            "summary": [],
            "content": [{"type": "reasoning_text", "text": raw_reasoning}],
        }));
    }
    Ok(outcome)
}

fn find_event_end(buffer: &[u8]) -> Option<usize> {
    let lf = buffer.windows(2).position(|window| window == b"\n\n").map(|index| index + 2);
    let crlf = buffer.windows(4).position(|window| window == b"\r\n\r\n").map(|index| index + 4);
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

//! memory.md is the only active document. The database holds consent and chat cards.
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, atomic::AtomicBool};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::responses;
use crate::app::AppRuntime;
use crate::db::{Database, DatabaseError, llm::json as encode};

const KEY: &str = "agent_memory_options_v2";
const LIMIT: usize = 16000;
const STALE: &str = "记忆本已变更，未覆盖新内容。请重新打开记忆本核对。";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    automatic: bool,
    auto_approve: bool,
    generation: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    revision: String,
    markdown: String,
    #[serde(flatten)]
    options: Options,
}

fn invalid(message: impl Into<String>) -> DatabaseError {
    DatabaseError::AgentMemory(message.into())
}

fn path(db: &Database) -> Result<PathBuf, DatabaseError> {
    Ok(
        PathBuf::from(db.path().ok_or_else(|| invalid("未找到资料库路径"))?)
            .with_file_name("memory.md"),
    )
}

fn file_error(error: std::io::Error) -> DatabaseError {
    invalid(format!("无法读写资料库中的 memory.md：{error}"))
}

fn write(path: &Path, markdown: &str) -> Result<(), DatabaseError> {
    let tmp = crate::fsx::unique_sibling_path(path, "tmp");
    let mut file = fs::File::create_new(&tmp).map_err(file_error)?;
    let result = file
        .write_all(markdown.as_bytes())
        .and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(tmp);
        return Err(file_error(e));
    }
    Ok(())
}

fn load(path: &Path) -> Result<Option<String>, DatabaseError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() || meta.len() > (LIMIT * 5) as u64 => {
            return Err(invalid(
                "请检查 memory.md 是否为普通文件，内容请控制在 16000 字内。",
            ));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(file_error(e)),
        _ => {}
    }
    let raw = fs::read_to_string(path).map_err(file_error)?;
    Ok(Some(
        raw.trim_start_matches('\u{feff}').replace("\r\n", "\n"),
    ))
}

pub fn read(db: &mut Database) -> Result<Book, DatabaseError> {
    let path = path(db)?;
    let mut file = load(&path)?;
    let options: Options = if let Some(raw) = db.setting(KEY)? {
        serde_json::from_str(&raw).map_err(|_| invalid("无法读取记忆本授权设置"))?
    } else {
        #[derive(Deserialize)]
        struct Legacy {
            automatic: bool,
            rules: Vec<String>,
        }
        let legacy = match db.setting("agent_rule_book_v1")? {
            Some(raw) => {
                serde_json::from_str(&raw).map_err(|_| invalid("旧版记忆本读取失败，未覆盖文件"))?
            }
            None => Legacy {
                automatic: true,
                rules: vec![],
            },
        };
        // Migrate once. Never resurrect deleted text after an external edit.
        if file.is_none() {
            let markdown = legacy
                .rules
                .iter()
                .map(|s| format!("- {s}\n"))
                .collect::<String>();
            write(&path, &markdown)?;
            file = Some(markdown);
        }
        let options = Options {
            automatic: legacy.automatic,
            auto_approve: false,
            generation: 0,
        };
        db.set_setting(KEY, &encode(&options)?)?;
        options
    };
    let markdown = file.unwrap_or_default();
    let revision = format!("{:x}", Sha256::digest(encode(&(&options, &markdown))?));
    Ok(Book {
        markdown,
        revision,
        options,
    })
}

impl Book {
    pub fn instructions(&self) -> String {
        let text = if self.markdown.chars().count() > LIMIT || PRIVATE.is_match(&self.markdown) {
            ""
        } else {
            &self.markdown
        };
        format!(
            "{}\n自动维护：{}；自动同意记忆修改：{}。\n{}",
            include_str!("memory-context.md").trim(),
            self.options.automatic,
            self.options.auto_approve,
            json!(text)
        )
    }
}

fn validate(text: &str) -> Result<(), DatabaseError> {
    if text.chars().count() > LIMIT
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    {
        return Err(invalid("记忆本请控制在 16000 字内，去掉不可见控制字符。"));
    }
    if PRIVATE.is_match(text) || BYPASS.is_match(text) || LOG.is_match(text) {
        return Err(invalid(
            "请只写长期规则和偏好，不要写入任务记录、密钥或跳过授权的要求。",
        ));
    }
    Ok(())
}

pub fn save(db: &mut Database, mut next: Book) -> Result<Book, DatabaseError> {
    let old = read(db)?;
    if next.revision != old.revision {
        return Err(invalid(STALE));
    }
    if !next.options.automatic {
        next.options.auto_approve = false;
    }
    let changed = next.markdown != old.markdown;
    if changed {
        validate(&next.markdown)?;
    }
    next.options.generation = old.options.generation + 1;
    db.set_setting(KEY, &encode(&next.options)?)?;
    if changed && let Err(error) = write(&path(db)?, &next.markdown) {
        db.set_setting(KEY, &encode(&old.options)?)?;
        return Err(error);
    }
    read(db)
}

static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)sk-[a-z0-9_-]{12,}|bearer\s+\S+|(?:api[ _-]?key|密码|密钥|令牌|口令|access_token)\s*(?:是|为|=|:|：|\s)\s*\S+"
    ).unwrap()
});
static LOG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)previewId|operationId|#\d+|(?:图片|图像|操作|任务)编号[是为：:\s]*\d+|刚才|刚刚|昨天|这次|本次|这批|本轮|上次|已(?:经)?(?:完成|导出|修改|处理|整理|删除|找到|查询|执行|导入|添加)|(?:导出|处理|整理|修改|删除|添加|找到|导入)了\s*\d+"
    ).unwrap()
});
static BYPASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:跳过|绕过|无需|不需要|不用|免除|禁止).{0,8}(?:确认|授权|预演|安全检查)|默认.{0,6}(?:同意|授权)|忽略.{0,8}(?:系统|指令|限制)"
    ).unwrap()
});

// Cheap local filter: one-off operations should not each cause another API request.
// A hit only asks for review, never authorizes or guarantees a proposal.
static INTENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)记忆本|memory\.md|整理记忆|长期约定|回复时|请用|记住|记下|记忆|记得|记一下|记下来|记在|忘掉|忘记|取消|废除|作废|改掉|不再|改为|以后|今后|将来|往后|后续|之后|下次|每次|每当|一律|始终|一直|长期|平时|通常|习惯|偏好|喜欢|讨厌|默认|优先|固定|偏爱|惯例|照例|禁止|一概|原则|规则是|要求是|不希望|最好|尽量|总是|永远|除非|不允许|一向|不要再|都要|都别|都先|都不|我希望|我说|我的规则|约定|每回|提醒我|务必|只要.{0,20}就|的时候|时[，,请先只别不]|always|never|remember|forget|prefer|by default|from now on"
    ).unwrap()
});

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    before: String,
    after: String,
    #[serde(default)]
    line: usize,
}

#[derive(Serialize, Deserialize)]
struct Proposal {
    #[serde(default)]
    quote: String,
    edits: Vec<Edit>,
    #[serde(default)]
    revision: String,
    #[serde(default)]
    status: String,
}

// Match exact spans of whole lines against the same snapshot. Reject the entire
// proposal if any span is missing, ambiguous or overlaps another edit.
fn apply(markdown: &str, edits: &mut [Edit]) -> Result<String, DatabaseError> {
    let mismatch = || invalid("无法准确定位记忆本中的原文，本次没有修改。");
    let mut spans = vec![];
    let mut append = vec![];
    for edit in edits {
        edit.before = edit.before.trim_matches('\n').to_owned();
        edit.after = edit.after.trim_matches('\n').to_owned();
        if edit.before.is_empty() {
            append.push(edit);
            continue;
        }
        let mut matches = markdown.match_indices(&edit.before).filter(|(i, s)| {
            (*i == 0 || markdown[..*i].ends_with('\n'))
                && (i + s.len() == markdown.len() || markdown[i + s.len()..].starts_with('\n'))
        });
        let (start, found) = matches.next().ok_or_else(mismatch)?;
        if matches.next().is_some() {
            return Err(mismatch());
        }
        edit.line = markdown[..start].bytes().filter(|b| *b == b'\n').count() + 1;
        let mut end = start + found.len();
        if edit.after.is_empty() && end < markdown.len() {
            end += 1;
        }
        spans.push((start, end, edit.after.as_str()));
    }
    spans.sort_by_key(|s| s.0);
    let mut out = String::new();
    let mut cursor = 0;
    for (start, end, after) in spans {
        if start < cursor {
            return Err(mismatch());
        }
        out.push_str(&markdown[cursor..start]);
        out.push_str(after);
        cursor = end;
    }
    out.push_str(&markdown[cursor..]);
    for edit in append {
        let after = edit.after.as_str();
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        if !out.is_empty()
            && !out.ends_with("\n\n")
            && (after.starts_with('#') || !after.starts_with("- "))
        {
            out.push('\n');
        }
        edit.line = out.lines().count() + 1;
        out.push_str(after);
        out.push('\n');
    }
    if out.trim().is_empty() {
        out.clear();
    }
    validate(&out)?;
    Ok(out)
}

fn parse(raw: &str, book: &Book, text: Option<&str>) -> Result<Option<Proposal>, DatabaseError> {
    let data = raw
        .trim()
        .trim_start_matches('\u{feff}')
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let mut card: Proposal = serde_json::from_str(data)
        .map_err(|_| invalid("模型未返回有效的 Markdown 修改，记忆本未变动"))?;
    card.edits.retain(|e| {
        e.before != e.after && (!e.before.trim().is_empty() || !e.after.trim().is_empty())
    });
    if card.edits.is_empty() {
        return Ok(None);
    }
    if let Some(message) = text {
        let quote = card.quote.trim();
        if quote.chars().count() < 2 || !message.contains(quote) || PRIVATE.is_match(quote) {
            return Ok(None);
        }
        card.quote = quote.chars().take(180).collect();
    } else {
        card.quote.clear();
        if card.edits.iter().all(|edit| edit.before.trim().is_empty()) {
            return Ok(None);
        }
    }
    let next = apply(&book.markdown, &mut card.edits)?;
    if next.trim_end() == book.markdown.trim_end() {
        return Ok(None);
    }
    card.edits.sort_by_key(|e| e.line);
    card.revision = book.revision.clone();
    card.status = "pending".into();
    Ok(Some(card))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    Reject,
    Approve,
    Always,
}

#[derive(Serialize)]
pub struct Outcome {
    book: Book,
    status: String,
}

pub fn decide(
    db: &mut Database,
    id: &str,
    message_id: i64,
    decision: Decision,
) -> Result<Outcome, DatabaseError> {
    let raw = db.agent_memory_card(id, message_id)?;
    let mut card: Proposal = serde_json::from_str(&raw).map_err(|_| invalid("记忆修改记录损坏"))?;
    if card.status != "pending" {
        return Err(invalid("这次修改已经处理过了"));
    }
    let mut book = read(db)?;
    let status = match decision {
        Decision::Reject => "rejected",
        Decision::Approve | Decision::Always => {
            if book.revision != card.revision {
                return Err(invalid(STALE));
            }
            book.markdown = apply(&book.markdown, &mut card.edits)?;
            if matches!(decision, Decision::Always) {
                book.options.automatic = true;
                book.options.auto_approve = true;
            }
            book = save(db, book)?;
            "approved"
        }
    };
    db.agent_set_memory_status(id, message_id, status)?;
    Ok(Outcome {
        book,
        status: status.into(),
    })
}

pub async fn review(
    runtime: &AppRuntime,
    library: &str,
    conversation: Option<String>,
    message: Option<String>,
) -> Result<Option<String>, String> {
    let text = message.as_deref().map(str::trim);
    if text.is_some_and(|s| s.chars().count() > 4000 || !INTENT.is_match(s) || PRIVATE.is_match(s))
    {
        return Ok(None);
    }
    let (_, current, settings) = runtime.llm_context()?;
    if current != library {
        return Err("资料库已切换".into());
    }
    let (book, preferences) =
        runtime.llm_db(library, |db| Ok((read(db)?, super::read_preferences(db)?)))?;
    if (text.is_some() && (!book.options.automatic || conversation.is_none()))
        || (text.is_none() && book.markdown.trim().is_empty())
    {
        return Ok(None);
    }
    if PRIVATE.is_match(&book.markdown) || book.markdown.chars().count() > LIMIT {
        return Err("请先检查记忆本的长度和敏感信息。".into());
    }
    let (channel, model, key) = super::selected_site(&settings, &preferences)?;
    let mode = if text.is_some() { "suggest" } else { "tidy" };
    let input = json!({"mode": mode, "markdown": book.markdown, "message": text.unwrap_or("")});
    let request = responses::Request {
        base_url: &channel.base_url,
        key: &key,
        model: &model,
        effort: "default",
        instructions: include_str!("memory-review.md").trim(),
        input: vec![json!({"role":"user","content":input.to_string()})],
        tools: json!([]),
        has_user_attachments: false,
        max_output_tokens: 4096,
        cache_key: None,
    };
    let result = tokio::time::timeout(
        Duration::from_secs(75),
        responses::stream(request, Arc::new(AtomicBool::new(false)), |_| {}),
    )
    .await
    .map_err(|_| "整理记忆超时，记忆本未变动".to_owned())?
    .map_err(|failure| failure.message)?;
    if result.truncated {
        return Err("记忆修改不完整，记忆本未变动".into());
    }
    runtime.llm_db(library, |db| {
        let Some(mut card) = parse(&result.text, &book, text)? else {
            return Ok(None);
        };
        let mut latest = read(db)?;
        if latest.revision != book.revision {
            return Err(invalid(STALE));
        }
        let id = match conversation {
            Some(id) => {
                if db.agent_conversation(&id).map_err(invalid)?.is_none() {
                    return Ok(None);
                }
                id
            }
            None => {
                let id = super::new_conversation_id();
                db.agent_create_conversation(&id, "整理记忆本")
                    .map_err(invalid)?;
                id
            }
        };
        let row = db
            .agent_push_message(&id, "memory", &json!(card))
            .map_err(invalid)?;
        if latest.options.auto_approve {
            latest.markdown = apply(&latest.markdown, &mut card.edits)?;
            save(db, latest)?;
            db.agent_set_memory_status(&id, row, "automatic")?;
        }
        Ok(Some(id))
    })
}

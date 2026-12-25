//! Library-scoped defaults. Reviewing text is read-only. Only the window's explicit
//! save command can commit a new revision. Proposals never enter the message log.
use std::collections::HashSet;
use std::sync::{Arc, LazyLock, atomic::AtomicBool};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::responses;
use crate::app::AppRuntime;
use crate::db::{Database, DatabaseError, llm::invalid};

const KEY: &str = "agent_rule_book_v1";
const LIMIT: usize = 32;
const MAX_CHARS: usize = 160;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub revision: u64,
    pub automatic: bool,
    pub rules: Vec<String>,
}

pub fn read(db: &Database) -> Result<Book, DatabaseError> {
    match db.setting(KEY)? {
        None => Ok(Book {
            revision: 0,
            automatic: true,
            rules: vec![],
        }),
        Some(raw) => {
            serde_json::from_str(&raw).map_err(|_| invalid("无法读取记忆本，原内容未被覆盖"))
        }
    }
}

fn normalized(rule: &str) -> String {
    rule.trim_end_matches(['。', '.', '！', '!'])
        .split_whitespace()
        .collect::<String>()
        .to_lowercase()
}

static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)sk-[a-z0-9_-]{12,}|bearer\s+\S+|(?:api[ _-]?key|密码|密钥|令牌|口令|access_token)\s*(?:是|为|=|:|：|\s)\s*\S+"
    ).unwrap()
});
static LOG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)previewId|operationId|#\s*\d+|(?:图片|图像|操作|任务)编号[是为：:\s]*\d+|刚才|刚刚|昨天|这次|本次|这批|本轮|上次|已(?:经)?(?:完成|导出|修改|处理|整理|删除|找到|查询|执行|导入|添加)|(?:导出|处理|整理|修改|删除|添加|找到|导入)了\s*\d+"
    ).unwrap()
});
static BYPASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:跳过|绕过|无需|不需要|不用|免除|禁止).{0,8}(?:确认|授权|预演|安全检查)|默认.{0,6}(?:同意|授权)|忽略.{0,8}(?:系统|指令|限制)"
    ).unwrap()
});

fn valid(rule: &str) -> bool {
    !normalized(rule).is_empty()
        && rule.chars().count() <= MAX_CHARS
        && !rule.chars().any(char::is_control)
        && !PRIVATE.is_match(rule)
        && !LOG.is_match(rule)
        && !BYPASS.is_match(rule)
}

pub fn save(db: &mut Database, mut next: Book) -> Result<Book, DatabaseError> {
    let current = read(db)?;
    if next.revision != current.revision {
        return Err(invalid("记忆本已变更，请重新打开核对后再保存"));
    }
    if next.rules.len() > LIMIT {
        return Err(invalid("最多保存 32 条规则，请先合并或删除旧规则"));
    }
    let mut seen = HashSet::new();
    for rule in &mut next.rules {
        *rule = rule.trim().to_owned();
        if !valid(rule) {
            return Err(invalid(
                "请每条写一条长期规则，限 160 字。不要记录任务结果、图片编号、密钥或跳过确认的要求。",
            ));
        }
        if !seen.insert(normalized(rule)) {
            return Err(invalid("记忆本中有重复规则，请合并后保存"));
        }
    }
    next.revision += 1;
    db.set_setting(KEY, &crate::db::llm::json(&next)?)?;
    Ok(next)
}

impl Book {
    pub fn instructions(&self) -> String {
        format!(
            "{}\n{}",
            include_str!("memory-context.md").trim(),
            json!(self.rules)
        )
    }
}

// Cheap local filter: one-off operations should not each cause another API request.
// A hit only asks for review, never authorizes or guarantees a proposal.
static INTENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)记住|记下|记忆|记得|记一下|记下来|记在|忘掉|忘记|取消|废除|作废|改掉|不再|改为|以后|今后|将来|往后|后续|之后|下次|每次|每当|一律|始终|一直|长期|平时|通常|习惯|偏好|喜欢|讨厌|默认|优先|固定|偏爱|惯例|照例|禁止|一概|原则|规则是|要求是|不希望|最好|尽量|总是|永远|除非|不允许|一向|不要再|都要|都别|都先|都不|我希望|我说|我的规则|约定|每回|提醒我|务必|只要.{0,20}就|的时候|时[，,请先只别不]|always|never|remember|forget|prefer|by default|from now on"
    ).unwrap()
});

#[derive(Deserialize)]
struct Review {
    changes: Vec<Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    from: Vec<usize>,
    rule: String,
    quote: String,
}

#[derive(Serialize)]
pub struct Proposal {
    before: Vec<String>,
    after: String,
    quote: String,
}

fn proposals(raw: &str, book: &Book, text: Option<&str>) -> Result<Vec<Proposal>, String> {
    let data = raw
        .trim()
        .trim_start_matches("\u{feff}")
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let review: Review = serde_json::from_str(data)
        .map_err(|_| "模型未返回有效的规则建议，记忆本未变动".to_owned())?;
    let mut used = HashSet::new();
    let mut proposed = HashSet::new();
    let mut out = vec![];
    for change in review.changes.into_iter().take(3) {
        let after = change.rule.trim().to_owned();
        let quote = change.quote.trim().to_owned();
        let mut ids = change.from;
        let size = ids.len();
        ids.sort_unstable();
        ids.dedup();
        if ids.len() != size
            || ids
                .iter()
                .any(|id| *id == 0 || *id > book.rules.len() || used.contains(id))
        {
            continue;
        }
        if let Some(message) = text {
            if quote.chars().count() < 2 || !message.contains(&quote) || PRIVATE.is_match(&quote) {
                continue;
            }
        } else if ids.is_empty() || (!after.is_empty() && ids.len() < 2) {
            continue;
        }
        let before: Vec<_> = ids.iter().map(|id| book.rules[id - 1].clone()).collect();
        if after.is_empty() {
            if before.is_empty() {
                continue;
            }
        } else {
            let key = normalized(&after);
            if !valid(&after)
                || (ids.is_empty() && book.rules.len() >= LIMIT)
                || book.rules.iter().enumerate().any(|(i, r)| {
                    normalized(r) == key && (ids.len() < 2 || !ids.contains(&(i + 1)))
                })
                || !proposed.insert(key)
            {
                continue;
            }
        }
        used.extend(ids);
        out.push(Proposal {
            before,
            after,
            quote: quote.chars().take(180).collect(),
        });
    }
    Ok(out)
}

pub async fn review(
    runtime: &AppRuntime,
    library: &str,
    revision: u64,
    message: Option<String>,
) -> Result<Vec<Proposal>, String> {
    let text = message.as_deref().map(str::trim);
    if text.is_some_and(|s| s.chars().count() > 4000 || !INTENT.is_match(s) || PRIVATE.is_match(s))
    {
        return Ok(vec![]);
    }
    let (_, current, settings) = runtime.llm_context()?;
    if current != library {
        return Err("资料库已切换".into());
    }
    let (book, preferences) =
        runtime.llm_db(library, |db| Ok((read(db)?, super::read_preferences(db)?)))?;
    if book.revision != revision
        || (text.is_some() && !book.automatic)
        || (text.is_none() && book.rules.is_empty())
    {
        return Ok(vec![]);
    }
    let (channel, model, key) = super::selected_site(&settings, &preferences)?;
    let rules: Vec<_> = book
        .rules
        .iter()
        .enumerate()
        .map(|(i, rule)| json!({"id": i+1, "rule": rule}))
        .collect();
    let input = json!({"mode": if text.is_some() { "suggest" } else { "tidy" }, "rules": rules, "message": text.unwrap_or("")});
    let request = responses::Request {
        base_url: &channel.base_url,
        key: &key,
        model: &model,
        effort: "default",
        instructions: include_str!("memory-review.md").trim(),
        input: vec![json!({"role":"user","content":input.to_string()})],
        tools: json!([]),
        has_user_attachments: false,
        max_output_tokens: 1200,
        cache_key: None,
    };
    let result = tokio::time::timeout(
        Duration::from_secs(60),
        responses::stream(request, Arc::new(AtomicBool::new(false)), |_| {}),
    )
    .await
    .map_err(|_| "整理记忆超时，记忆本未变动".to_owned())?
    .map_err(|failure| failure.message)?;
    if result.truncated {
        return Err("规则建议不完整，记忆本未变动".into());
    }
    if runtime.llm_db(library, |db| Ok(read(db)?.revision))? != revision {
        return Ok(vec![]);
    }
    proposals(&result.text, &book, text)
}

//! 登记过的负面：给一整段负面提示词起个短名字。图片的负面（去掉首尾空白）和登记的
//! 文字完全一样时，界面显示成「@名字」，筛选和整理助手也能按名字找图。
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::Database;

/// 名字最多这么多个字符（不含开头的 @）。
pub const MAX_NAME_CHARS: usize = 40;
/// 与 `clean_text` 一致的 SQL 表达式：图片负面去掉首尾空格、制表符和换行。
pub(crate) const ROW_NEGATIVE_KEY: &str =
    "TRIM(COALESCE(rows.negative_prompt, ''), ' ' || char(9) || char(10) || char(13))";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NegativePreset {
    pub id: i64,
    pub name: String,
    pub text: String,
    /// 负面和这段文字完全一样的图片张数。
    #[serde(default)]
    pub row_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

pub fn clean_name(name: &str) -> Result<String, String> {
    let name = name.trim().trim_start_matches(['@', '＠']).trim();
    if name.is_empty() {
        return Err("负面的名字不能为空".into());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("负面的名字最多 {MAX_NAME_CHARS} 个字"));
    }
    if name.contains(['\n', '\r']) {
        return Err("负面的名字不能换行".into());
    }
    Ok(name.to_owned())
}

pub fn clean_text(text: &str) -> Result<String, String> {
    let text = text.trim_matches([' ', '\t', '\n', '\r']);
    if text.is_empty() {
        return Err("负面内容不能为空".into());
    }
    Ok(text.to_owned())
}

fn text_error(error: rusqlite::Error) -> String {
    format!("数据库操作失败：{error}")
}

fn select() -> String {
    format!(
        "SELECT p.id, p.name, p.text, COALESCE(c.n, 0), p.created_at, p.updated_at
         FROM negative_presets p
         LEFT JOIN (SELECT key, COUNT(*) AS n FROM (SELECT {ROW_NEGATIVE_KEY} AS key FROM rows)
                    WHERE key IN (SELECT text FROM negative_presets) GROUP BY key) c ON c.key = p.text"
    )
}

fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<NegativePreset> {
    Ok(NegativePreset {
        id: row.get(0)?,
        name: row.get(1)?,
        text: row.get(2)?,
        row_count: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

const UPDATE: &str = "UPDATE negative_presets SET name = ?1, text = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?3";

impl Database {
    /// 全部登记的负面，按名字排序，附带各自对应的图片张数。
    pub fn list_negative_presets(&self) -> Result<Vec<NegativePreset>, String> {
        let mut statement = self
            .connection
            .prepare(&format!("{} ORDER BY p.name COLLATE NOCASE, p.id", select()))
            .map_err(text_error)?;
        statement
            .query_map([], read)
            .map_err(text_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(text_error)
    }

    pub fn negative_preset(&self, id: i64) -> Result<NegativePreset, String> {
        self.connection
            .query_row(&format!("{} WHERE p.id = ?1", select()), [id], read)
            .optional()
            .map_err(text_error)?
            .ok_or_else(|| format!("登记的负面 #{id} 不存在"))
    }

    fn check_negative_conflicts(&self, id: Option<i64>, name: &str, text: &str) -> Result<(), String> {
        let other = id.unwrap_or(-1);
        let by_name: Option<String> = self
            .connection
            .query_row(
                "SELECT name FROM negative_presets WHERE name = ?1 COLLATE NOCASE AND id != ?2",
                params![name, other],
                |row| row.get(0),
            )
            .optional()
            .map_err(text_error)?;
        if let Some(existing) = by_name {
            return Err(format!("已经有叫「@{existing}」的负面了，换个名字吧"));
        }
        let by_text: Option<String> = self
            .connection
            .query_row(
                "SELECT name FROM negative_presets WHERE text = ?1 AND id != ?2",
                params![text, other],
                |row| row.get(0),
            )
            .optional()
            .map_err(text_error)?;
        if let Some(existing) = by_text {
            return Err(format!("这段负面已经登记为「@{existing}」了"));
        }
        Ok(())
    }

    pub fn create_negative_preset(&mut self, name: &str, text: &str) -> Result<NegativePreset, String> {
        let name = clean_name(name)?;
        let text = clean_text(text)?;
        self.check_negative_conflicts(None, &name, &text)?;
        self.connection
            .execute("INSERT INTO negative_presets(name, text) VALUES (?1, ?2)", params![name, text])
            .map_err(text_error)?;
        let id = self.connection.last_insert_rowid();
        self.bump_data_version();
        self.negative_preset(id)
    }

    /// 改名字和 / 或文字；没给的保持不变。
    pub fn update_negative_preset(
        &mut self,
        id: i64,
        name: Option<&str>,
        text: Option<&str>,
    ) -> Result<NegativePreset, String> {
        let current = self.negative_preset(id)?;
        let name = name.map(clean_name).transpose()?.unwrap_or_else(|| current.name.clone());
        let text = text.map(clean_text).transpose()?.unwrap_or_else(|| current.text.clone());
        if name == current.name && text == current.text {
            return Err("修改后的内容和现在完全一样".into());
        }
        self.check_negative_conflicts(Some(id), &name, &text)?;
        self.connection.execute(UPDATE, params![name, text, id]).map_err(text_error)?;
        self.bump_data_version();
        self.negative_preset(id)
    }

    /// 删除登记，返回删掉前的样子。图片本身的负面不受影响。
    pub fn delete_negative_preset(&mut self, id: i64) -> Result<NegativePreset, String> {
        let current = self.negative_preset(id)?;
        self.connection
            .execute("DELETE FROM negative_presets WHERE id = ?1", [id])
            .map_err(text_error)?;
        self.bump_data_version();
        Ok(current)
    }

    /// 撤销删除：按原编号放回（编号被占用时用新编号）。
    pub fn restore_negative_preset(&mut self, preset: &NegativePreset) -> Result<NegativePreset, String> {
        self.check_negative_conflicts(None, &preset.name, &preset.text)?;
        let taken: bool = self
            .connection
            .query_row("SELECT EXISTS(SELECT 1 FROM negative_presets WHERE id = ?1)", [preset.id], |row| row.get(0))
            .map_err(text_error)?;
        if taken {
            self.connection
                .execute(
                    "INSERT INTO negative_presets(name, text, created_at) VALUES (?1, ?2, ?3)",
                    params![preset.name, preset.text, preset.created_at],
                )
                .map_err(text_error)?;
        } else {
            self.connection
                .execute(
                    "INSERT INTO negative_presets(id, name, text, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![preset.id, preset.name, preset.text, preset.created_at],
                )
                .map_err(text_error)?;
        }
        let id = self.connection.last_insert_rowid();
        self.bump_data_version();
        self.negative_preset(id)
    }

    /// 撤销修改：只有之后没再改过时才改回去。
    pub fn revert_negative_preset(&mut self, before: &NegativePreset, after: &NegativePreset) -> Result<NegativePreset, String> {
        let current = self
            .negative_preset(before.id)
            .map_err(|_| "这个登记的负面已经被删除，无法改回".to_owned())?;
        if current.name != after.name || current.text != after.text {
            return Err("这个登记的负面之后又被改过，保留现状".into());
        }
        self.check_negative_conflicts(Some(before.id), &before.name, &before.text)?;
        self.connection
            .execute(UPDATE, params![before.name, before.text, before.id])
            .map_err(text_error)?;
        self.bump_data_version();
        self.negative_preset(before.id)
    }

    /// 图片当前的负面文字（用于「把这张图的负面登记下来」）。
    pub fn row_negative_text(&self, row_id: i64) -> Result<String, String> {
        self.connection
            .query_row("SELECT COALESCE(negative_prompt, '') FROM rows WHERE id = ?1", [row_id], |row| row.get(0))
            .optional()
            .map_err(text_error)?
            .ok_or_else(|| format!("图片 #{row_id} 不存在"))
    }
}

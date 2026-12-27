//! 组合导出：把主窗口选中的图（正向）和登记的负面两两配对，导出成智绘姬 JSON。
//! 这里只负责读出参与配对的图片，以及保存「分组 / TAG → 负面」的绑定。
use std::collections::HashMap;

use rusqlite::TransactionBehavior;
use serde::{Deserialize, Serialize};

use super::tags::{TARGET_ROWS_TABLE, create_selection_rows, drop_selection_tables};
use super::{Database, RowSelection};

/// 一次最多拿多少张图来配对，太多了界面放不下，也没法一格一格挑。
pub const MAX_COMBO_SOURCE_ROWS: usize = 2000;
const BINDINGS_SETTING: &str = "combo_export_bindings_v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboSourceRow {
    pub id: i64,
    pub positive_prompt: String,
    pub artists: String,
    pub original_negative: String,
    pub sampler: Option<String>,
    pub noise_schedule: Option<String>,
    pub steps: Option<u32>,
    pub scale: Option<String>,
    pub cfg_rescale: Option<String>,
    pub seed: Option<String>,
    pub group_id: Option<i64>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboSources {
    /// 选区里一共有多少张图；超过上限时 `rows` 为空。
    pub total: usize,
    pub limit: usize,
    pub rows: Vec<ComboSourceRow>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ComboBindingKind {
    Group,
    Tag,
}

/// 「在这个分组里 / 带这个 TAG 的图，配这几个负面」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboBinding {
    pub kind: ComboBindingKind,
    #[serde(default)]
    pub group_id: Option<i64>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub preset_ids: Vec<i64>,
}

fn sql_error(error: rusqlite::Error) -> String {
    format!("数据库操作失败：{error}")
}

impl Database {
    pub fn combo_export_sources(&mut self, selection: &RowSelection) -> Result<ComboSources, String> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql_error)?;
        create_selection_rows(&transaction, selection).map_err(|error| error.to_string())?;
        let total: i64 = transaction
            .query_row(&format!("SELECT COUNT(*) FROM {TARGET_ROWS_TABLE}"), [], |row| row.get(0))
            .map_err(sql_error)?;
        let total = total.max(0) as usize;
        let mut rows = Vec::new();
        if total <= MAX_COMBO_SOURCE_ROWS {
            {
                let mut statement = transaction
                    .prepare(&format!(
                        "SELECT rows.id, COALESCE(rows.positive_prompt, ''), COALESCE(rows.artists, ''),
                                COALESCE(rows.negative_prompt, ''), rows.generation_sampler,
                                rows.generation_noise_schedule, rows.generation_steps,
                                CAST(rows.generation_scale AS TEXT), CAST(rows.generation_cfg_rescale AS TEXT),
                                rows.generation_seed, rows.group_id
                         FROM {TARGET_ROWS_TABLE} AS target JOIN rows ON rows.id = target.id
                         ORDER BY rows.id"
                    ))
                    .map_err(sql_error)?;
                let mapped = statement
                    .query_map([], |row| {
                        Ok(ComboSourceRow {
                            id: row.get(0)?,
                            positive_prompt: row.get(1)?,
                            artists: row.get(2)?,
                            original_negative: row.get(3)?,
                            sampler: row.get(4)?,
                            noise_schedule: row.get(5)?,
                            steps: row.get(6)?,
                            scale: row.get(7)?,
                            cfg_rescale: row.get(8)?,
                            seed: row.get(9)?,
                            group_id: row.get(10)?,
                            tags: Vec::new(),
                        })
                    })
                    .map_err(sql_error)?;
                for row in mapped {
                    rows.push(row.map_err(sql_error)?);
                }
            }
            let index: HashMap<i64, usize> = rows.iter().enumerate().map(|(i, row)| (row.id, i)).collect();
            let mut statement = transaction
                .prepare(&format!(
                    "SELECT row_tags.row_id, tags.name FROM {TARGET_ROWS_TABLE} AS target
                     JOIN row_tags ON row_tags.row_id = target.id
                     JOIN tags ON tags.id = row_tags.tag_id"
                ))
                .map_err(sql_error)?;
            let mut tag_rows = statement.query([]).map_err(sql_error)?;
            while let Some(tag_row) = tag_rows.next().map_err(sql_error)? {
                let row_id: i64 = tag_row.get(0).map_err(sql_error)?;
                if let Some(&position) = index.get(&row_id) {
                    rows[position].tags.push(tag_row.get(1).map_err(sql_error)?);
                }
            }
        }
        drop_selection_tables(&transaction).map_err(|error| error.to_string())?;
        transaction.commit().map_err(sql_error)?;
        Ok(ComboSources { total, limit: MAX_COMBO_SOURCE_ROWS, rows })
    }

    pub fn combo_export_bindings(&self) -> Result<Vec<ComboBinding>, String> {
        let json = self.setting(BINDINGS_SETTING).map_err(|error| error.to_string())?;
        Ok(json
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default())
    }

    pub fn set_combo_export_bindings(&mut self, bindings: &[ComboBinding]) -> Result<(), String> {
        let cleaned: Vec<ComboBinding> = bindings
            .iter()
            .filter_map(|binding| {
                let mut binding = binding.clone();
                match binding.kind {
                    ComboBindingKind::Group => {
                        binding.group_id?;
                        binding.tag = None;
                    }
                    ComboBindingKind::Tag => {
                        let tag = binding.tag.as_deref().map(str::trim).filter(|tag| !tag.is_empty())?;
                        binding.tag = Some(tag.to_owned());
                        binding.group_id = None;
                    }
                }
                binding.preset_ids.sort_unstable();
                binding.preset_ids.dedup();
                Some(binding)
            })
            .collect();
        let json = serde_json::to_string(&cleaned).map_err(|error| error.to_string())?;
        self.set_setting(BINDINGS_SETTING, &json).map_err(|error| error.to_string())
    }
}

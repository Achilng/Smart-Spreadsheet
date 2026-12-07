use rusqlite::functions::FunctionFlags;
use rusqlite::types::Value;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use super::negative_presets::ROW_NEGATIVE_KEY;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterNegativePresetOperator {
    /// 负面就是这段登记的负面。
    Is,
    IsNot,
    /// 负面是任意一段登记过的负面。
    AnyRegistered,
    /// 负面不是任何登记过的负面（包括没有负面）。
    NoneRegistered,
}

/// 筛选里「模型版本」用的显示名，和图片角上的版本徽章一致（如 v5、v4.5 F）；
/// 认不出的模型就是原名，没有模型是「未知模型」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelLabelCount {
    pub label: String,
    pub count: i64,
}

/// SQL 函数 model_label(模型原名)：供「模型版本」筛选使用。
pub(super) fn register(connection: &Connection) -> rusqlite::Result<()> {
    connection.create_scalar_function(
        "model_label",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |context| {
            let model: Option<String> = context.get(0)?;
            Ok(super::agent::model_label(model.as_deref()))
        },
    )
}

impl super::Database {
    /// 资料库里出现过的模型版本和张数，张数多的在前。
    pub fn model_label_counts(&self) -> Result<Vec<ModelLabelCount>, super::DatabaseError> {
        let mut statement = self.connection.prepare(
            "SELECT model_label(generation_model) AS label, COUNT(*) FROM rows GROUP BY label ORDER BY 2 DESC, label",
        )?;
        let counts = statement
            .query_map([], |row| Ok(ModelLabelCount { label: row.get(0)?, count: row.get(1)? }))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(counts)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterTagOperator {
    HasAll,
    HasAny,
    HasNone,
    IsEmpty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterGroupOperator {
    Is,
    IsNot,
    IsEmpty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterArtistOperator {
    ContainsAny,
    ContainsNone,
    IsSingle,
    IsMultiple,
    IsEmpty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterVibeOperator {
    HasAny,
    HasNone,
    Count,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterNoteOperator {
    Contains,
    IsEmpty,
    IsNotEmpty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterPromptOperator {
    ContainsAll,
    ContainsAny,
    ContainsNone,
    IsEmpty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterNumericOperator {
    Equal,
    NotEqual,
    GreaterThan,
    GreaterOrEqual,
    LessThan,
    LessOrEqual,
    Between,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterNumericComparison {
    pub operator: FilterNumericOperator,
    pub value: f64,
    pub second_value: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterImageDimensionField {
    Width,
    Height,
    AspectRatio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterOrientation {
    Landscape,
    Portrait,
    Square,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterGenerationTextField {
    Model,
    Sampler,
    NoiseSchedule,
    Seed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterTextOperator {
    Contains,
    Equals,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterGenerationNumberField {
    Steps,
    Scale,
    CfgRescale,
}

/// 资料库浏览使用的临时筛选条件。所有条件之间固定为 AND；单个条件内部的
/// “全部/任意/不包含”由对应 operator 表达。该结构不落库，避免与自动规则耦合。
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LibraryFilter {
    SelectedImages {
        #[serde(rename = "rowIds")]
        row_ids: Vec<i64>,
    },
    Favorite,
    Tag {
        operator: FilterTagOperator,
        #[serde(default)]
        values: Vec<String>,
    },
    Group {
        operator: FilterGroupOperator,
        #[serde(rename = "groupId", alias = "group_id")]
        group_id: Option<i64>,
    },
    Artist {
        operator: FilterArtistOperator,
        #[serde(default)]
        values: Vec<String>,
    },
    Vibe {
        operator: FilterVibeOperator,
        comparison: Option<FilterNumericComparison>,
    },
    Note {
        operator: FilterNoteOperator,
        #[serde(default)]
        value: String,
        #[serde(default, rename = "caseSensitive", alias = "case_sensitive")]
        case_sensitive: bool,
    },
    Prompt {
        operator: FilterPromptOperator,
        #[serde(default)]
        values: Vec<String>,
        #[serde(default, rename = "caseSensitive", alias = "case_sensitive")]
        case_sensitive: bool,
    },
    Metadata {
        parsed: bool,
    },
    ImageDimension {
        field: FilterImageDimensionField,
        comparison: FilterNumericComparison,
    },
    Orientation {
        orientation: FilterOrientation,
    },
    GenerationText {
        field: FilterGenerationTextField,
        operator: FilterTextOperator,
        value: String,
        #[serde(default, rename = "caseSensitive", alias = "case_sensitive")]
        case_sensitive: bool,
    },
    GenerationNumber {
        field: FilterGenerationNumberField,
        comparison: FilterNumericComparison,
    },
    /// 模型版本，和图片角上的版本徽章一致（见 `model_label`）。
    ModelLabel {
        label: String,
    },
    /// 登记过的负面（图片负面去掉首尾空白后和登记文字完全一样）。
    NegativePreset {
        operator: FilterNegativePresetOperator,
        #[serde(default, rename = "presetId", alias = "preset_id")]
        preset_id: Option<i64>,
    },
}

fn normalized_values(values: &[String]) -> Vec<String> {
    let mut normalized = Vec::new();
    for value in values
        .iter()
        .flat_map(|value| value.split([',', '，', '\n', '\r']))
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if !normalized.iter().any(|existing| existing == value) {
            normalized.push(value.to_owned());
        }
    }
    normalized
}

fn push_text(params: &mut Vec<Value>, value: String) -> String {
    params.push(Value::Text(value));
    format!("?{}", params.len())
}

fn push_real(params: &mut Vec<Value>, value: f64) -> String {
    params.push(Value::Real(value));
    format!("?{}", params.len())
}

fn numeric_predicate(
    expression: &str,
    comparison: &FilterNumericComparison,
    params: &mut Vec<Value>,
) -> String {
    let first = push_real(params, comparison.value);
    match comparison.operator {
        FilterNumericOperator::Equal => format!("{expression} = {first}"),
        FilterNumericOperator::NotEqual => format!("{expression} != {first}"),
        FilterNumericOperator::GreaterThan => format!("{expression} > {first}"),
        FilterNumericOperator::GreaterOrEqual => format!("{expression} >= {first}"),
        FilterNumericOperator::LessThan => format!("{expression} < {first}"),
        FilterNumericOperator::LessOrEqual => format!("{expression} <= {first}"),
        FilterNumericOperator::Between => {
            let second = push_real(params, comparison.second_value.unwrap_or(comparison.value));
            format!("{expression} BETWEEN MIN({first}, {second}) AND MAX({first}, {second})")
        }
    }
}

fn text_predicate(
    expression: &str,
    operator: FilterTextOperator,
    value: &str,
    case_sensitive: bool,
    params: &mut Vec<Value>,
) -> String {
    let value = if case_sensitive {
        value.to_owned()
    } else {
        value.to_lowercase()
    };
    let parameter = push_text(params, value);
    let expression = if case_sensitive {
        format!("COALESCE({expression}, '')")
    } else {
        format!("LOWER(COALESCE({expression}, ''))")
    };
    match operator {
        FilterTextOperator::Contains => format!("INSTR({expression}, {parameter}) > 0"),
        FilterTextOperator::Equals => format!("{expression} = {parameter}"),
    }
}

fn artist_token_expression() -> &'static str {
    // 新格式逐行保存；REPLACE 同时防御尚未完成重建的逗号分隔旧格式。
    "CHAR(10) || LOWER(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(COALESCE(rows.artists, '')), 'artist:', ''), CHAR(13), CHAR(10)), ',', CHAR(10)), '，', CHAR(10))) || CHAR(10)"
}

fn artist_contains(value: &str, params: &mut Vec<Value>) -> String {
    let lowered = value.trim().to_lowercase();
    let normalized = lowered
        .strip_prefix("artist:")
        .unwrap_or(&lowered)
        .trim()
        .to_owned();
    let parameter = push_text(params, format!("\n{normalized}\n"));
    format!("INSTR({}, {parameter}) > 0", artist_token_expression())
}

fn prompt_contains(value: &str, case_sensitive: bool, params: &mut Vec<Value>) -> String {
    let value = if case_sensitive {
        value.trim().to_owned()
    } else {
        value.trim().to_lowercase()
    };
    let parameter = push_text(params, value);
    [
        "rows.positive_prompt",
        "rows.character_prompt",
        "rows.negative_prompt",
    ]
    .into_iter()
    .map(|expression| {
        let expression = if case_sensitive {
            format!("COALESCE({expression}, '')")
        } else {
            format!("LOWER(COALESCE({expression}, ''))")
        };
        format!("INSTR({expression}, {parameter}) > 0")
    })
    .collect::<Vec<_>>()
    .join(" OR ")
}

fn compile_filter(filter: &LibraryFilter, params: &mut Vec<Value>) -> String {
    match filter {
        LibraryFilter::SelectedImages { row_ids } => {
            let ids = push_text(params, serde_json::to_string(row_ids).expect("integer array"));
            format!("rows.id IN (SELECT value FROM json_each({ids}))")
        }
        LibraryFilter::Favorite => "rows.favorite = 1".into(),
        LibraryFilter::Tag { operator, values } => {
            let values = normalized_values(values);
            match operator {
                FilterTagOperator::IsEmpty =>
                    "NOT EXISTS (SELECT 1 FROM row_tags WHERE row_tags.row_id = rows.id)".into(),
                FilterTagOperator::HasAll => {
                    if values.is_empty() {
                        return "1".into();
                    }
                    values
                        .into_iter()
                        .map(|value| {
                            let parameter = push_text(params, value);
                            format!(
                                "EXISTS (SELECT 1 FROM row_tags JOIN tags ON tags.id = row_tags.tag_id WHERE row_tags.row_id = rows.id AND tags.name = {parameter} COLLATE BINARY)"
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(" AND ")
                }
                FilterTagOperator::HasAny | FilterTagOperator::HasNone => {
                    if values.is_empty() {
                        return if matches!(operator, FilterTagOperator::HasAny) { "0" } else { "1" }.into();
                    }
                    let parameters = values
                        .into_iter()
                        .map(|value| push_text(params, value))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let exists = format!(
                        "EXISTS (SELECT 1 FROM row_tags JOIN tags ON tags.id = row_tags.tag_id WHERE row_tags.row_id = rows.id AND tags.name COLLATE BINARY IN ({parameters}))"
                    );
                    if matches!(operator, FilterTagOperator::HasNone) {
                        format!("NOT ({exists})")
                    } else {
                        exists
                    }
                }
            }
        }
        LibraryFilter::Group { operator, group_id } => match operator {
            FilterGroupOperator::IsEmpty => "rows.group_id IS NULL".into(),
            FilterGroupOperator::Is => group_id.map_or_else(
                || "0".into(),
                |id| {
                    params.push(Value::Integer(id));
                    format!("rows.group_id = ?{}", params.len())
                },
            ),
            FilterGroupOperator::IsNot => group_id.map_or_else(
                || "1".into(),
                |id| {
                    params.push(Value::Integer(id));
                    format!("(rows.group_id IS NULL OR rows.group_id != ?{})", params.len())
                },
            ),
        },
        LibraryFilter::Artist { operator, values } => {
            let values = normalized_values(values);
            match operator {
                FilterArtistOperator::IsEmpty => "TRIM(COALESCE(rows.artists, '')) = ''".into(),
                FilterArtistOperator::IsSingle =>
                    "TRIM(COALESCE(rows.artists, '')) != '' AND INSTR(rows.artists, CHAR(10)) = 0 AND INSTR(rows.artists, ',') = 0 AND INSTR(rows.artists, '，') = 0".into(),
                FilterArtistOperator::IsMultiple =>
                    "TRIM(COALESCE(rows.artists, '')) != '' AND (INSTR(rows.artists, CHAR(10)) > 0 OR INSTR(rows.artists, ',') > 0 OR INSTR(rows.artists, '，') > 0)".into(),
                FilterArtistOperator::ContainsAny | FilterArtistOperator::ContainsNone => {
                    if values.is_empty() {
                        return if matches!(operator, FilterArtistOperator::ContainsAny) { "0" } else { "1" }.into();
                    }
                    let joined = values
                        .iter()
                        .map(|value| artist_contains(value, params))
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    if matches!(operator, FilterArtistOperator::ContainsNone) {
                        format!("NOT ({joined})")
                    } else {
                        format!("({joined})")
                    }
                }
            }
        }
        LibraryFilter::Vibe { operator, comparison } => match operator {
            FilterVibeOperator::HasAny => "COALESCE(rows.vibe_reference_count, 0) > 0".into(),
            FilterVibeOperator::HasNone => "COALESCE(rows.vibe_reference_count, 0) = 0".into(),
            FilterVibeOperator::Count => comparison.as_ref().map_or_else(
                || "0".into(),
                |comparison| numeric_predicate("COALESCE(rows.vibe_reference_count, 0)", comparison, params),
            ),
        },
        LibraryFilter::Note { operator, value, case_sensitive } => match operator {
            FilterNoteOperator::IsEmpty => "TRIM(COALESCE(rows.note, '')) = ''".into(),
            FilterNoteOperator::IsNotEmpty => "TRIM(COALESCE(rows.note, '')) != ''".into(),
            FilterNoteOperator::Contains => text_predicate(
                "rows.note",
                FilterTextOperator::Contains,
                value.trim(),
                *case_sensitive,
                params,
            ),
        },
        LibraryFilter::Prompt { operator, values, case_sensitive } => {
            let values = normalized_values(values);
            match operator {
                FilterPromptOperator::IsEmpty =>
                    "TRIM(COALESCE(rows.positive_prompt, '')) = '' AND TRIM(COALESCE(rows.character_prompt, '')) = '' AND TRIM(COALESCE(rows.negative_prompt, '')) = ''".into(),
                FilterPromptOperator::ContainsAll => {
                    if values.is_empty() {
                        return "1".into();
                    }
                    values
                        .iter()
                        .map(|value| format!("({})", prompt_contains(value, *case_sensitive, params)))
                        .collect::<Vec<_>>()
                        .join(" AND ")
                }
                FilterPromptOperator::ContainsAny | FilterPromptOperator::ContainsNone => {
                    if values.is_empty() {
                        return if matches!(operator, FilterPromptOperator::ContainsAny) { "0" } else { "1" }.into();
                    }
                    let joined = values
                        .iter()
                        .map(|value| format!("({})", prompt_contains(value, *case_sensitive, params)))
                        .collect::<Vec<_>>()
                        .join(" OR ");
                    if matches!(operator, FilterPromptOperator::ContainsNone) {
                        format!("NOT ({joined})")
                    } else {
                        format!("({joined})")
                    }
                }
            }
        }
        LibraryFilter::Metadata { parsed } => {
            if *parsed { "rows.metadata_failed = 0" } else { "rows.metadata_failed = 1" }.into()
        }
        LibraryFilter::ImageDimension { field, comparison } => {
            let expression = match field {
                FilterImageDimensionField::Width => "rows.image_width",
                FilterImageDimensionField::Height => "rows.image_height",
                FilterImageDimensionField::AspectRatio =>
                    "(CAST(rows.image_width AS REAL) / NULLIF(rows.image_height, 0))",
            };
            numeric_predicate(expression, comparison, params)
        }
        LibraryFilter::Orientation { orientation } => match orientation {
            FilterOrientation::Landscape => "rows.image_width > rows.image_height".into(),
            FilterOrientation::Portrait => "rows.image_height > rows.image_width".into(),
            FilterOrientation::Square => "rows.image_width = rows.image_height".into(),
        },
        LibraryFilter::GenerationText { field, operator, value, case_sensitive } => {
            let expression = match field {
                FilterGenerationTextField::Model => "rows.generation_model",
                FilterGenerationTextField::Sampler => "rows.generation_sampler",
                FilterGenerationTextField::NoiseSchedule => "rows.generation_noise_schedule",
                FilterGenerationTextField::Seed => "rows.generation_seed",
            };
            text_predicate(expression, *operator, value.trim(), *case_sensitive, params)
        }
        LibraryFilter::GenerationNumber { field, comparison } => {
            let expression = match field {
                FilterGenerationNumberField::Steps => "rows.generation_steps",
                FilterGenerationNumberField::Scale => "rows.generation_scale",
                FilterGenerationNumberField::CfgRescale => "rows.generation_cfg_rescale",
            };
            numeric_predicate(expression, comparison, params)
        }
        LibraryFilter::ModelLabel { label } => {
            let parameter = push_text(params, label.trim().to_owned());
            format!("model_label(rows.generation_model) = {parameter}")
        }
        LibraryFilter::NegativePreset { operator, preset_id } => match operator {
            FilterNegativePresetOperator::AnyRegistered =>
                format!("{ROW_NEGATIVE_KEY} IN (SELECT text FROM negative_presets)"),
            FilterNegativePresetOperator::NoneRegistered =>
                format!("{ROW_NEGATIVE_KEY} NOT IN (SELECT text FROM negative_presets)"),
            FilterNegativePresetOperator::Is | FilterNegativePresetOperator::IsNot => {
                let Some(id) = preset_id else {
                    return if matches!(operator, FilterNegativePresetOperator::Is) { "0" } else { "1" }.into();
                };
                params.push(Value::Integer(*id));
                let preset = format!("(SELECT text FROM negative_presets WHERE id = ?{})", params.len());
                if matches!(operator, FilterNegativePresetOperator::Is) {
                    format!("{ROW_NEGATIVE_KEY} = {preset}")
                } else {
                    format!("{ROW_NEGATIVE_KEY} IS NOT {preset}")
                }
            }
        },
    }
}

pub(super) fn append_library_filters(
    mut predicate: String,
    filters: &[LibraryFilter],
    params: &mut Vec<Value>,
) -> String {
    for filter in filters {
        let compiled = compile_filter(filter, params);
        predicate = format!("({predicate}) AND ({compiled})");
    }
    predicate
}

#[cfg(test)]
mod tests {
    use rusqlite::{Connection, params_from_iter};

    use super::*;

    fn prompt_database() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE rows (
                    id INTEGER PRIMARY KEY,
                    positive_prompt TEXT,
                    character_prompt TEXT,
                    negative_prompt TEXT
                );
                INSERT INTO rows VALUES (1, 'girl, blue eyes', 'long hair', 'bad hands');
                INSERT INTO rows VALUES (2, 'landscape', 'LONG HAIR', 'GIRL');
                INSERT INTO rows VALUES (3, 'cat', NULL, NULL);
                INSERT INTO rows VALUES (4, NULL, NULL, NULL);",
            )
            .unwrap();
        connection
    }

    fn matching_ids(connection: &Connection, filter: LibraryFilter) -> Vec<i64> {
        let mut params = Vec::new();
        let predicate = append_library_filters("1".into(), &[filter], &mut params);
        let mut statement = connection
            .prepare(&format!("SELECT id FROM rows WHERE {predicate} ORDER BY id"))
            .unwrap();
        statement
            .query_map(params_from_iter(params.iter()), |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    #[test]
    fn prompt_filters_search_positive_character_and_negative_prompts() {
        let connection = prompt_database();
        assert_eq!(
            matching_ids(
                &connection,
                LibraryFilter::Prompt {
                    operator: FilterPromptOperator::ContainsAll,
                    values: vec!["girl".into(), "long hair".into()],
                    case_sensitive: false,
                },
            ),
            vec![1, 2]
        );
        assert_eq!(
            matching_ids(
                &connection,
                LibraryFilter::Prompt {
                    operator: FilterPromptOperator::ContainsAny,
                    values: vec!["blue eyes".into(), "landscape".into()],
                    case_sensitive: false,
                },
            ),
            vec![1, 2]
        );
        assert_eq!(
            matching_ids(
                &connection,
                LibraryFilter::Prompt {
                    operator: FilterPromptOperator::ContainsNone,
                    values: vec!["girl".into(), "long hair".into()],
                    case_sensitive: false,
                },
            ),
            vec![3, 4]
        );
        assert_eq!(
            matching_ids(
                &connection,
                LibraryFilter::Prompt {
                    operator: FilterPromptOperator::IsEmpty,
                    values: vec![],
                    case_sensitive: false,
                },
            ),
            vec![4]
        );
    }
}

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

use serde::Deserialize;

use crate::fsx::{TemporaryFile, has_extension, replace_output_file, unique_sibling_path};

/// 组合导出的一条：名字、正向、负面。配对、去重和起名都在界面里做完了。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboExportItem {
    pub name: String,
    pub positive: String,
    pub negative: String,
}

/// 按智绘姬 JSON 的格式写出（与「导出为智绘姬 JSON」一致），保持传入顺序。
/// 先写临时文件，成功后再替换目标文件。
pub fn export_combo_zhihuiji_json(destination: &Path, items: &[ComboExportItem]) -> Result<usize, String> {
    if !has_extension(destination, "json") {
        return Err(format!("导出路径必须是 .json 文件：{}", destination.display()));
    }
    if items.is_empty() {
        return Err("没有可以导出的组合".into());
    }
    let mut names = HashSet::with_capacity(items.len());
    for item in items {
        if item.positive.trim().is_empty() {
            return Err(format!("「{}」的正向是空的，不能导出", item.name));
        }
        if item.negative.trim().is_empty() {
            return Err(format!("「{}」的负面是空的，不能导出", item.name));
        }
        if !names.insert(item.name.as_str()) {
            return Err(format!("有两条组合的名字都是「{}」，请重新打开面板后再试", item.name));
        }
    }

    let write = || -> std::io::Result<()> {
        let temp_path = unique_sibling_path(destination, "json-tmp");
        let mut temp_guard = TemporaryFile::new(temp_path.clone());
        let mut writer = BufWriter::new(File::create(&temp_path)?);
        writer.write_all(b"{\n  \"presets\": {")?;
        for (index, item) in items.iter().enumerate() {
            if index > 0 {
                writer.write_all(b",")?;
            }
            writer.write_all(b"\n    ")?;
            serde_json::to_writer(&mut writer, &item.name)?;
            writer.write_all(b": {\n      \"fixedPrompt\": ")?;
            serde_json::to_writer(&mut writer, &item.positive)?;
            writer.write_all(b",\n      \"fixedPrompt_end\": \"\",\n      \"negativePrompt\": ")?;
            serde_json::to_writer(&mut writer, &item.negative)?;
            writer.write_all(b"\n    }")?;
        }
        writer.write_all(b"\n  },\n  \"images\": {}\n}\n")?;
        writer.flush()?;
        writer.get_ref().sync_all()?;
        drop(writer);
        replace_output_file(&temp_path, destination)?;
        temp_guard.commit();
        Ok(())
    };
    write().map_err(|error| format!("写出文件失败：{error}"))?;
    Ok(items.len())
}

use super::files::{move_rejected_image, validate_rejected_directory};
use super::metadata::{
    MetadataInspection, ProcessImageContext, build_new_row, finish_perceptual_hashes,
    inspect_metadata, stage_source,
};
use super::progress::ProgressReporter;
use super::source::{prepare_source, source_identity_root};
use super::types::{ImageImportError, ImageImportOutcome, ImageImportProgress, ImageImportStage};
use crate::db::identity::{archive_member_identity, file_identity};
use crate::db::{
    DatabaseError, NewRow, OriginalFileUpdate, RuleExecutionSummary, RuleExecutionTrigger,
    SourceType,
};
use crate::pipeline::scan::{SourceImage, collect_png_files};
use crate::pipeline::{cancel, parallel};
use crate::storage::content_hash::sha256_file;
use crate::storage::{
    DataDirectory, OriginalCheck, StagingDir, StorageError, canonical_display_path,
    check_original, read_file_id,
};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

impl DataDirectory {
    /// 从 PNG 文件夹、单个 PNG 或 zip/7z/rar 压缩包追加导入图片元数据。
    ///
    /// 已入库（身份键相同）的图片跳过；压缩包正常图片提取副本到
    /// `files/<批次ID>/`，文件夹正常图片直接引用原路径。读取失败或正负提示词
    /// 均为空的图片不入库，并移动到用户配置的异常图片目录。
    pub fn import_images(
        &self,
        input: &Path,
        progress: impl Fn(ImageImportProgress) + Sync,
    ) -> Result<ImageImportOutcome, ImageImportError> {
        self.import_source(input, None, progress)
    }

    /// 把同一文件夹下的多张 PNG 作为一个批次导入，效果等同于逐张导入后合并：
    /// 身份键、库内路径与单张导入一致，但只走一次查重、写库、规则和画师前缀检查。
    pub fn import_image_files(
        &self,
        files: &[PathBuf],
        progress: impl Fn(ImageImportProgress) + Sync,
    ) -> Result<ImageImportOutcome, ImageImportError> {
        let first = files
            .first()
            .ok_or_else(|| ImageImportError::NoImagesFound(PathBuf::new()))?;
        let folder = first
            .parent()
            .ok_or_else(|| ImageImportError::NoImagesFound(first.clone()))?;
        let folder_display = canonical_display_path(folder);
        for file in files {
            let same_folder = file
                .parent()
                .is_some_and(|parent| canonical_display_path(parent) == folder_display);
            if !same_folder {
                return Err(ImageImportError::FilesNotInSameFolder(file.clone()));
            }
        }
        self.import_source(folder, Some(files), progress)
    }

    fn import_source(
        &self,
        input: &Path,
        files: Option<&[PathBuf]>,
        progress: impl Fn(ImageImportProgress) + Sync,
    ) -> Result<ImageImportOutcome, ImageImportError> {
        let reporter = ProgressReporter::new(progress);
        let input_display = canonical_display_path(input);
        let rejected_root = match self.rejected_images_directory()? {
            Some(dir) => dir,
            None => {
                let default = self.default_rejected_images_directory();
                self.set_rejected_images_directory(&default)?;
                default
            }
        };
        if rejected_root.exists() && !rejected_root.is_dir() {
            return Err(ImageImportError::Storage(
                StorageError::RejectedImagesPathNotDirectory(rejected_root),
            ));
        }
        fs::create_dir_all(&rejected_root)?;

        // 压缩包先解压到运行临时目录；文件夹与单 PNG 直接扫描。
        let (scan_root, source_type, run_temp) = match files {
            Some(_) => (input.to_owned(), SourceType::Folder, None),
            None => prepare_source(input, &reporter)?,
        };
        // 多文件导入按"单张图片"规则校验：异常目录不能就是这些图片所在的文件夹。
        let rejected_check_input = files.and_then(|files| files.first()).map_or(input, PathBuf::as_path);
        validate_rejected_directory(rejected_check_input, source_type, &rejected_root)?;
        if cancel::is_requested() {
            return Err(ImageImportError::Cancelled);
        }

        reporter.emit(ImageImportStage::Scanning, 0, 0, true);
        let images = match files {
            Some(files) => collect_selected_png_files(files)?,
            None => collect_png_files(&scan_root)?,
        };
        if images.is_empty() {
            return Err(ImageImportError::NoImagesFound(input.to_owned()));
        }
        if cancel::is_requested() {
            return Err(ImageImportError::Cancelled);
        }
        let total_found = images.len();
        reporter.emit(ImageImportStage::Scanning, total_found, total_found, true);

        // 身份键：文件夹图用规范化根目录拼相对路径（避免逐文件 canonicalize），
        // 压缩包图用压缩包路径 + 包内相对路径。
        let scan_root_display = if files.is_some() {
            input_display.clone()
        } else {
            source_identity_root(input, &input_display, source_type)
        };
        let identity_for = |image: &SourceImage| -> String {
            match source_type {
                SourceType::Archive => {
                    archive_member_identity(&input_display, &image.relative_path)
                }
                _ => file_identity(&format!("{scan_root_display}\\{}", image.relative_path)),
            }
        };
        let mut identities: Vec<String> = images.iter().map(identity_for).collect();

        let mut database = self.open_database()?;
        let artist_prefix_enabled = database.auto_artist_prefix_on_import()?;
        let mut existing = database.existing_identities(&identities)?;
        // 同一位置上的文件和库里记录的不一样（大小或修改时间变了）时，先核对旧记录的原图：
        // 原图被移走（按文件编号找到）就更新它的位置；找不到就标记并让出位置。
        // 这两种情况下这个位置上的文件都是另一张图，按新图处理。
        if source_type == SourceType::Folder {
            for (image, identity) in images.iter().zip(&identities) {
                if !existing.contains(identity) {
                    continue;
                }
                let Some(record) = database.original_file_record_by_identity(identity)? else {
                    continue;
                };
                let unchanged = record.source_size == i64::try_from(image.size).ok()
                    && record.source_mtime == image.modified_nanos
                    && record.source_size.is_some();
                if unchanged {
                    continue;
                }
                let check = check_original(&record, false);
                let still_here = check.still_at_recorded_path();
                if let Some(update) = check.into_update(record.row_id) {
                    database.apply_original_file_updates(&[update])?;
                }
                if !still_here {
                    existing.remove(identity);
                }
            }
        }

        // 拆分已存在与新增：已存在的行只带身份键与变化检测字段，不读元数据。
        let mut skipped_rows = Vec::with_capacity(existing.len());
        let mut metadata_jobs = Vec::with_capacity(images.len() - existing.len());
        for (index, (image, identity)) in images.into_iter().zip(&mut identities).enumerate() {
            let ordinal = u32::try_from(index + 1).map_err(|_| DatabaseError::RowCountOverflow)?;
            if existing.contains(identity) {
                skipped_rows.push((
                    ordinal,
                    std::mem::take(identity),
                    image.size,
                    image.modified_nanos,
                    None,
                ));
            } else {
                metadata_jobs.push((index, image));
            }
        }
        drop(existing);

        // 身份键全新的图片先读取 metadata；异常图片不进入数据库候选，也不参与内容去重。
        // 各并行阶段支持用户取消：取消只发生在写库之前，不会留下半截数据。
        let metadata_total = metadata_jobs.len();
        reporter.emit(ImageImportStage::Processing, 0, metadata_total, true);
        let inspected = parallel::parallel_map_cancellable(
            metadata_jobs,
            parallel::worker_count(metadata_total),
            cancel::flag(),
            |_, (index, image)| (index, inspect_metadata(image)),
            |completed| {
                reporter.emit(
                    ImageImportStage::Processing,
                    completed,
                    metadata_total,
                    completed == metadata_total,
                );
            },
        )
        .ok_or(ImageImportError::Cancelled)?;
        let mut rejected = Vec::new();
        let mut hash_jobs = Vec::new();
        for (index, inspection) in inspected {
            match inspection {
                MetadataInspection::Valid(image) => hash_jobs.push((index, image)),
                MetadataInspection::Rejected(image) => rejected.push(image),
            }
        }

        // 仅正常图片并行计算内容哈希。按扫描顺序保留首次出现的内容；
        // 库内或本批次重复项只构造最小候选供追加事务计数，不复制副本。
        let hash_total = hash_jobs.len();
        reporter.emit(ImageImportStage::Hashing, 0, hash_total, true);
        let hashed = parallel::parallel_map_cancellable(
            hash_jobs,
            parallel::worker_count(hash_total),
            cancel::flag(),
            |_, (index, image)| {
                let content_hash = sha256_file(&image.source.absolute_path).ok();
                (index, image, content_hash)
            },
            |completed| {
                reporter.emit(
                    ImageImportStage::Hashing,
                    completed,
                    hash_total,
                    completed == hash_total,
                );
            },
        )
        .ok_or(ImageImportError::Cancelled)?;
        let library_hashes = {
            let candidate_hashes = hashed
                .iter()
                .filter_map(|(_, _, hash)| hash.clone())
                .collect::<Vec<_>>();
            database.existing_content_hashes(&candidate_hashes)?
        };
        let mut seen_in_batch = HashSet::new();

        // 和库里已有图片内容相同、但那张图的原图已经找不到时，这张就是它的原图：
        // 写库前把原图位置更新到这里（只改位置，不动提示词、TAG、备注）。
        let mut relink_candidates: Vec<(PathBuf, String, i64, Option<i64>, String)> = Vec::new();
        let mut new_jobs = Vec::new();
        for (index, image, content_hash) in hashed {
            let library_hash = content_hash
                .as_ref()
                .filter(|hash| library_hashes.contains(*hash));
            let duplicate = library_hash.is_some()
                || content_hash
                    .as_ref()
                    .is_some_and(|hash| !seen_in_batch.insert(hash.clone()));
            if duplicate {
                if source_type == SourceType::Folder
                    && let Some(hash) = library_hash
                {
                    relink_candidates.push((
                        image.source.absolute_path,
                        format!("{scan_root_display}\\{}", image.source.relative_path),
                        i64::try_from(image.source.size).unwrap_or(i64::MAX),
                        image.source.modified_nanos,
                        hash.clone(),
                    ));
                }
                skipped_rows.push((
                    u32::try_from(index + 1).map_err(|_| DatabaseError::RowCountOverflow)?,
                    std::mem::take(&mut identities[index]),
                    image.source.size,
                    image.source.modified_nanos,
                    content_hash,
                ));
            } else {
                new_jobs.push((index, image, content_hash));
            }
        }
        drop(seen_in_batch);
        drop(library_hashes);

        let mut rows = Vec::with_capacity(skipped_rows.len() + new_jobs.len());
        for (source_ordinal, identity, size, source_mtime, content_hash) in skipped_rows {
            rows.push(NewRow {
                source_ordinal,
                identity,
                source_size: i64::try_from(size).ok(),
                source_mtime,
                content_hash,
                ..NewRow::default()
            });
        }

        finish_perceptual_hashes(
            new_jobs.iter_mut().map(|(_, image, _)| image.as_mut()),
            &reporter,
        )
        .ok_or(ImageImportError::Cancelled)?;

        let staging = StagingDir::create(&self.files_path())?;
        let process_context = ProcessImageContext {
            source_type,
            input_display: &input_display,
            scan_root_display: &scan_root_display,
            staging_root: staging.path(),
        };
        let copy_total = new_jobs.len();
        let first_failure = AtomicUsize::new(copy_total);
        let stage = ImageImportStage::Copying;
        reporter.emit(stage, 0, copy_total, true);
        let file_ids = parallel::parallel_map_cancellable(
            new_jobs.iter().map(|(_, image, _)| &image.source).collect(),
            parallel::worker_count(copy_total).min(4),
            cancel::flag(),
            |index, source| {
                if index >= first_failure.load(Ordering::Relaxed) {
                    return Ok(None);
                }
                let result = stage_source(source, &process_context);
                if result.is_err() {
                    first_failure.fetch_min(index, Ordering::Relaxed);
                }
                result
            },
            |copied| {
                if first_failure.load(Ordering::Relaxed) == copy_total {
                    reporter.emit(stage, copied, copy_total, copied == copy_total);
                }
            },
        )
        .ok_or(ImageImportError::Cancelled)?;
        for ((index, image, content_hash), file_id) in new_jobs.into_iter().zip(file_ids) {
            if cancel::is_requested() {
                return Err(ImageImportError::Cancelled);
            }
            rows.push(build_new_row(
                *image,
                std::mem::take(&mut identities[index]),
                index,
                &process_context,
                content_hash,
                file_id?,
            ));
        }
        drop(identities);
        rows.sort_unstable_by_key(|row| row.source_ordinal);

        let files_root = self.files_path();
        let has_staged_files = fs::read_dir(staging.path())?.next().is_some();
        // 最后一个可取消检查点：从这里开始进入写库事务，不再响应取消。
        if cancel::is_requested() {
            return Err(ImageImportError::Cancelled);
        }
        let mut relinked_existing = 0_u64;
        for (absolute, display_path, size, mtime, hash) in relink_candidates {
            let records = database.original_file_records_by_content_hash(&hash)?;
            let [record] = records.as_slice() else {
                continue;
            };
            let check = check_original(record, false);
            if check != OriginalCheck::Missing {
                // 原图其实还在（比如外接硬盘重新插上了）：只刷新它自己的状态。
                if let Some(update) = check.into_update(record.row_id) {
                    database.apply_original_file_updates(&[update])?;
                }
                continue;
            }
            database.apply_original_file_updates(&[OriginalFileUpdate::Found {
                row_id: record.row_id,
                path: display_path,
                size: Some(size),
                mtime,
                file_id: read_file_id(&absolute),
            }])?;
            if database.original_file_records_for_rows(&[record.row_id])?
                .first()
                .is_some_and(|updated| !updated.original_missing)
            {
                relinked_existing += 1;
            }
        }
        let outcome = database.append_batch(source_type, &input_display, &rows, |batch_id| {
            if !has_staged_files {
                return Ok(());
            }
            let target = files_root.join(batch_id.to_string());
            fs::rename(staging.path(), &target)
                .map_err(|error| format!("无法落位批次文件目录 {}: {error}", target.display()))
        })?;
        drop(rows);
        let rule_execution = database
            .execute_automation_rules(RuleExecutionTrigger::Import, &outcome.added_row_ids)
            .unwrap_or_else(|error| {
                RuleExecutionSummary::failed(
                    RuleExecutionTrigger::Import,
                    outcome.added_row_ids.len(),
                    error,
                )
            });
        let (
            artist_prefix_scanned_rows,
            artist_prefix_changed_rows,
            artist_prefix_changed_fields,
            artist_prefix_error,
        ) = if artist_prefix_enabled {
            match database.apply_confirmed_artist_prefix_to_rows(&outcome.added_row_ids) {
                Ok(result) => (
                    result.scanned_rows,
                    result.changed_rows,
                    result.prompt_fields_changed,
                    None,
                ),
                Err(error) => (0, 0, 0, Some(error.to_string())),
            }
        } else {
            (0, 0, 0, None)
        };

        let metadata_rejected = u64::try_from(rejected.len()).unwrap_or(u64::MAX);
        let mut rejected_moved = 0_u64;
        let mut rejected_move_failures = 0_u64;
        for image in rejected {
            if move_rejected_image(&image, &rejected_root).is_ok() {
                rejected_moved += 1;
            } else {
                rejected_move_failures += 1;
            }
        }

        drop(run_temp);
        Ok(ImageImportOutcome {
            batch_id: outcome.batch_id,
            source_type,
            total_found,
            added: outcome.added,
            skipped_existing: outcome.skipped_existing,
            skipped_content: outcome.skipped_content,
            changed_existing: outcome.changed_existing,
            relinked_existing,
            metadata_rejected,
            rejected_moved,
            rejected_move_failures,
            rule_execution,
            artist_prefix_enabled,
            artist_prefix_scanned_rows,
            artist_prefix_changed_rows,
            artist_prefix_changed_fields,
            artist_prefix_error,
        })
    }
}

/// 逐个扫描选中的 PNG（每张的相对路径就是文件名），按文件名排序并去掉重复项。
fn collect_selected_png_files(files: &[PathBuf]) -> Result<Vec<SourceImage>, ImageImportError> {
    let mut images = Vec::with_capacity(files.len());
    for file in files {
        images.extend(collect_png_files(file)?);
    }
    images.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    images.dedup_by(|left, right| left.relative_path == right.relative_path);
    Ok(images)
}

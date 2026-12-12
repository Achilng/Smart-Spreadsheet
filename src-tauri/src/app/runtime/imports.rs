use super::{AppRuntime, AppRuntimeError, RuntimeSnapshot, ensure_startup_valid};
use crate::db::{BatchSummary, RowSelection};
use crate::storage::{
    DataDirectory, ExistingImageUpdateOutcome, ImageImportError, ImageImportOutcome,
    ImageImportProgress, RowDeletionReport,
};
use std::path::{Path, PathBuf};

impl AppRuntime {
    pub(crate) fn import_images(
        &self,
        path: impl AsRef<Path>,
        progress: impl Fn(ImageImportProgress) + Sync,
    ) -> Result<(RuntimeSnapshot, ImageImportOutcome), AppRuntimeError> {
        self.run_image_import(|directory| directory.import_images(path.as_ref(), progress))
    }

    pub(crate) fn import_image_files(
        &self,
        files: &[PathBuf],
        progress: impl Fn(ImageImportProgress) + Sync,
    ) -> Result<(RuntimeSnapshot, ImageImportOutcome), AppRuntimeError> {
        self.run_image_import(|directory| directory.import_image_files(files, progress))
    }

    fn run_image_import(
        &self,
        import: impl FnOnce(&DataDirectory) -> Result<ImageImportOutcome, ImageImportError>,
    ) -> Result<(RuntimeSnapshot, ImageImportOutcome), AppRuntimeError> {
        let state = self.lock_state()?;
        ensure_startup_valid(&state)?;
        let directory = state
            .active
            .as_ref()
            .ok_or(AppRuntimeError::NotConfigured)?
            .clone();
        // 导入可能持续较久，提前释放状态锁，避免阻塞查询等其他操作。
        drop(state);
        let outcome = import(&directory)?;
        // Queue only this import's new rows, after import rules have finished.
        // An extraction setup error must never turn a successful import into a failure.
        if outcome.added > 0 {
            let mut current = self.lock_state()?;
            if current.active.as_ref().is_some_and(|active| active.root() == directory.root()) {
                let db = current.database()?;
                let queued = db.row_ids_for_batch(outcome.batch_id).and_then(|row_ids| {
                    db.llm_create(Some(&RowSelection::Explicit { row_ids }), false, false, vec![], true)
                });
                if let Err(error) = queued {
                    let _ = db.set_setting("local_llm_enqueue_error", &error.to_string());
                } else {
                    let _ = db.set_setting("local_llm_enqueue_error", "");
                }
            }
        }
        // 导入走独立连接写库，常驻连接上的查询缓存必须失效。
        self.lock_state()?.invalidate_query_cache();
        Ok((self.snapshot()?, outcome))
    }

    pub(crate) fn update_existing_images(
        &self,
        path: impl AsRef<Path>,
        progress: impl Fn(ImageImportProgress) + Sync,
    ) -> Result<(RuntimeSnapshot, ExistingImageUpdateOutcome), AppRuntimeError> {
        let state = self.lock_state()?;
        ensure_startup_valid(&state)?;
        let directory = state
            .active
            .as_ref()
            .ok_or(AppRuntimeError::NotConfigured)?
            .clone();
        drop(state);
        let outcome = directory.update_existing_images(path.as_ref(), progress)?;
        self.lock_state()?.invalidate_query_cache();
        Ok((self.snapshot()?, outcome))
    }

    pub(crate) fn delete_rows(
        &self,
        selection: &RowSelection,
        trash_originals: bool,
    ) -> Result<(RuntimeSnapshot, RowDeletionReport), AppRuntimeError> {
        self.delete_rows_with_progress(&self.active_directory()?, selection, trash_originals, |_, _, _| {})
    }

    pub(crate) fn delete_rows_with_progress(
        &self,
        directory: &DataDirectory,
        selection: &RowSelection,
        trash_originals: bool,
        progress: impl FnMut(&str, usize, usize),
    ) -> Result<(RuntimeSnapshot, RowDeletionReport), AppRuntimeError> {
        let _guard = self.guard_deletion()?;
        let mut before = self.snapshot()?;
        if before.data_directory.as_deref() != Some(directory.root()) {
            return Err(AppRuntimeError::Busy("资料库已切换，请重新选择图片。".into()));
        }
        let outcome = self.with_database(|database| database.delete_rows(selection))?;
        let report = directory.finish_deletion(
            outcome, trash_originals, |path| trash::delete(path).is_ok(), progress,
        );
        if let Some(summary) = before.library.as_mut() {
            summary.row_count = summary.row_count.saturating_sub(report.deleted_rows);
        }
        Ok((self.snapshot().unwrap_or(before), report))
    }

    pub(crate) fn undo_import_batch(
        &self,
        batch_id: i64,
    ) -> Result<(RuntimeSnapshot, RowDeletionReport), AppRuntimeError> {
        let row_ids = self.with_database(|db| db.row_ids_for_batch(batch_id))?;
        let (_, report) = self.delete_rows(&RowSelection::Explicit { row_ids }, false)?;
        let removed = self.with_database_mut(|db| db.delete_batch_if_empty(batch_id))?;
        if !removed {
            return Err(crate::db::DatabaseError::BatchNotFound(batch_id).into());
        }
        // delete_rows 后的快照仍包含空批次，删除批次后重新取摘要。
        Ok((self.snapshot()?, report))
    }

    pub(crate) fn list_batches(&self) -> Result<Vec<BatchSummary>, AppRuntimeError> {
        self.with_database(|db| db.list_batches())
    }
}

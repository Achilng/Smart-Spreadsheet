use std::cell::OnceCell;
use std::path::Path;
use std::sync::{Mutex, TryLockError};

use super::{AppRuntime, AppRuntimeError, ensure_startup_valid};
use crate::db::{Database, DatabaseError, ImageQuery, ImageReader, RowImageLocator};
use crate::images::{ImageData, ImageVariant};
use crate::storage::{DataDirectory, SimilarImageMatch};

#[derive(Debug)]
pub(super) struct QueryImageReader {
    directory: DataDirectory,
    path: String,
    reader: OnceCell<Option<ImageReader>>,
}

struct ImageReaderScope<'a>(&'a Mutex<Option<QueryImageReader>>);

impl Drop for ImageReaderScope<'_> {
    fn drop(&mut self) {
        // 即使读取线程异常退出，也要在释放 state 前关闭连接，允许切库、清库或迁移。
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

impl AppRuntime {
    /// 仅用于不改动业务数据的筛选查询。分页临时表和搜索缓存仍由主连接维护。
    pub(super) fn with_filtered_query<T>(
        &self,
        query: impl FnOnce(&mut Database) -> Result<T, DatabaseError>,
    ) -> Result<T, AppRuntimeError> {
        let mut state = self.lock_state()?;
        ensure_startup_valid(&state)?;
        let directory = state.active.clone().ok_or(AppRuntimeError::NotConfigured)?;
        let database = state.database()?;
        let _scope = if let Some(path) = database.path()
            && let Ok(mut slot) = self.image_reader.lock()
        {
            *slot = Some(QueryImageReader {
                directory,
                path,
                reader: OnceCell::new(),
            });
            Some(ImageReaderScope(&self.image_reader))
        } else {
            None
        };
        Ok(query(database)?)
    }

    /// 角色提示词在派发后台任务前绑定目录。筛选期间借用已确认的目录，
    /// 未命中时先释放图片锁，再走常规目录检查。
    pub(crate) fn image_directory(&self) -> Result<DataDirectory, AppRuntimeError> {
        if let Ok(slot) = self.image_reader.lock()
            && let Some(active) = slot.as_ref()
        {
            return Ok(active.directory.clone());
        }
        self.active_directory()
    }

    /// 只在锁内取出同一资料库的目录和图片元数据，文件读取、解码仍然并行。
    fn with_image_query<T>(
        &self,
        lookup: impl Fn(ImageQuery<'_>) -> Result<T, DatabaseError>,
    ) -> Result<(DataDirectory, T), AppRuntimeError> {
        let mut state = match self.state.try_lock() {
            Ok(state) => state,
            Err(TryLockError::Poisoned(_)) => return Err(AppRuntimeError::StatePoisoned),
            Err(TryLockError::WouldBlock) => {
                if let Ok(slot) = self.image_reader.lock()
                    && let Some(active) = slot.as_ref()
                    && let Some(reader) = active.reader.get_or_init(|| ImageReader::open(&active.path))
                {
                    match lookup(ImageQuery::ReadOnly(reader)) {
                        Ok(value) => return Ok((active.directory.clone(), value)),
                        Err(DatabaseError::Sqlite(_)) => {}
                        Err(error) => return Err(error.into()),
                    }
                }
                // 必须先释放副连接锁再等 state，避免与筛选结束时的清理互相等待。
                self.lock_state()?
            }
        };
        ensure_startup_valid(&state)?;
        let directory = state.active.clone().ok_or(AppRuntimeError::NotConfigured)?;
        Ok((directory, lookup(ImageQuery::Main(state.database()?))?))
    }

    pub(crate) fn row_vibe_reference_count(&self, row_id: i64) -> Result<Option<u32>, AppRuntimeError> {
        let (_, count) = self.with_image_query(|query| query.row_vibe_reference_count(row_id))?;
        Ok(count)
    }

    pub(crate) fn multi_thumbnails(
        &self,
        ids: &[i64],
        variant: ImageVariant,
    ) -> Result<Vec<u8>, AppRuntimeError> {
        let (directory, locators) = self.with_image_query(|query| query.row_image_locators(ids))?;
        let mut batch = Vec::new();
        for locator in locators {
            let image = locator.and_then(|row| {
                crate::images::load_row_image(&directory, &row, variant).ok()
            });
            let bytes = image.map(|image| image.png_bytes).unwrap_or_default();
            batch.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            batch.extend_from_slice(&bytes);
        }
        Ok(batch)
    }

    pub(crate) fn row_thumbnail(&self, row_id: i64) -> Result<Vec<u8>, AppRuntimeError> {
        self.row_image(row_id, ImageVariant::Thumbnail)
    }

    pub(crate) fn row_gallery_preview(&self, row_id: i64) -> Result<Vec<u8>, AppRuntimeError> {
        self.row_image(row_id, ImageVariant::GalleryPreview)
    }

    pub(crate) fn row_preview(&self, row_id: i64) -> Result<Vec<u8>, AppRuntimeError> {
        self.row_image(row_id, ImageVariant::Preview)
    }

    pub(crate) fn row_original(&self, row_id: i64) -> Result<Vec<u8>, AppRuntimeError> {
        self.row_image(row_id, ImageVariant::Original)
    }

    pub(crate) fn row_original_limited(
        &self,
        row_id: i64,
        limit: usize,
    ) -> Result<Option<Vec<u8>>, AppRuntimeError> {
        let (directory, locator) = self.image_source(row_id)?;
        Ok(crate::images::original_limited(&directory, &locator, limit)?)
    }

    pub(crate) fn preview_data(
        &self,
        row_id: i64,
        variant: ImageVariant,
    ) -> Result<ImageData, AppRuntimeError> {
        let (directory, locator) = self.image_source(row_id)?;
        Ok(crate::images::preview_data(&directory, &locator, variant)?)
    }

    pub(crate) fn original_data(&self, row_id: i64) -> Result<ImageData, AppRuntimeError> {
        let (directory, locator) = self.image_source(row_id)?;
        Ok(crate::images::original_data(&directory, &locator)?)
    }

    fn image_source(&self, row_id: i64) -> Result<(DataDirectory, RowImageLocator), AppRuntimeError> {
        if row_id <= 0 {
            return Err(crate::images::RowImageError::InvalidRowId(row_id).into());
        }
        self.with_image_query(|query| query.row_image_locator(row_id))
    }

    fn row_image(&self, row_id: i64, variant: ImageVariant) -> Result<Vec<u8>, AppRuntimeError> {
        let (directory, locator) = self.image_source(row_id)?;
        Ok(crate::images::load_row_image(&directory, &locator, variant)?.png_bytes)
    }

    pub(crate) fn search_similar_images(
        &self,
        query_path: impl AsRef<Path>,
        threshold: u32,
    ) -> Result<Vec<SimilarImageMatch>, AppRuntimeError> {
        let directory = self.active_directory()?;
        Ok(directory.search_similar_images(query_path.as_ref(), threshold)?)
    }
}

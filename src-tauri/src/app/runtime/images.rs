use super::{AppRuntime, AppRuntimeError, ensure_startup_valid};
use crate::images::ImageVariant;
use crate::storage::SimilarImageMatch;
use std::path::Path;

impl AppRuntime {
    pub(crate) fn row_vibe_reference_count(&self, row_id: i64) -> Result<Option<u32>, AppRuntimeError> {
        self.with_database(|database| database.row_vibe_reference_count(row_id))
    }

    pub(crate) fn multi_thumbnails(
        &self,
        ids: &[i64],
        variant: ImageVariant,
    ) -> Result<Vec<u8>, AppRuntimeError> {
        let (directory, locators) = {
            let mut state = self.lock_state()?;
            ensure_startup_valid(&state)?;
            let directory = state.active.clone().ok_or(AppRuntimeError::NotConfigured)?;
            let database = state.database()?;
            let locators = ids.iter().map(|id| database.row_image_locator(*id)).collect::<Vec<_>>();
            (directory, locators)
        };
        let mut batch = Vec::new();
        for locator in locators {
            let image = locator.ok().and_then(|row| {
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

    fn row_image(&self, row_id: i64, variant: ImageVariant) -> Result<Vec<u8>, AppRuntimeError> {
        if row_id <= 0 {
            return Err(crate::images::RowImageError::InvalidRowId(row_id).into());
        }
        let mut state = self.lock_state()?;
        ensure_startup_valid(&state)?;
        let directory = state
            .active
            .as_ref()
            .ok_or(AppRuntimeError::NotConfigured)?
            .clone();
        // Only resolve the row under the database lock. Reuse the window's connection;
        // filesystem reads and image decoding remain concurrent after releasing it.
        let locator = state.database()?.row_image_locator(row_id)?;
        drop(state);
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

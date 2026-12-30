use super::{AppRuntime, AppRuntimeError};
use crate::db::{DedupeCluster, DedupeMode, RowQuery, RowPage, SortMode};

impl AppRuntime {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn list_dedupe_clusters(
        &self,
        dedupe: DedupeMode,
        query: &RowQuery,
    ) -> Result<Vec<DedupeCluster>, AppRuntimeError> {
        self.with_filtered_query(|db| {
            db.filtered_clusters(
                dedupe,
                query,
            )
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn get_dedupe_cluster_members(
        &self,
        dedupe: DedupeMode,
        key: &str,
        query: &RowQuery,
        offset: u64,
        limit: u32,
        sort: SortMode,
    ) -> Result<RowPage, AppRuntimeError> {
        self.with_filtered_query(|db| {
            db.filtered_cluster_members(
                dedupe,
                key,
                query,
                offset,
                limit,
                sort,
            )
        })
    }

    pub(crate) fn set_dedupe_alias(
        &self,
        mode: DedupeMode,
        key: &str,
        alias: &str,
    ) -> Result<(), AppRuntimeError> {
        self.with_database_mut(|db| db.set_dedupe_alias(mode, key, alias))
    }
}

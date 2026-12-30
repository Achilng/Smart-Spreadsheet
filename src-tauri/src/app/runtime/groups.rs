use super::{AppRuntime, AppRuntimeError};
use crate::db::{
    DedupeMode, GroupChanges, GroupEdit, GroupSummary, RowPage, RowQuery, RowSelection, SortMode,
};

impl AppRuntime {
    pub(crate) fn create_group(&self, name: &str) -> Result<GroupSummary, AppRuntimeError> {
        self.with_database_mut(|db| db.create_group(name))
    }

    pub(crate) fn restore_group(
        &self,
        group: &GroupSummary,
    ) -> Result<GroupSummary, AppRuntimeError> {
        self.with_database_mut(|db| db.restore_group(group))
    }

    pub(crate) fn rename_group(
        &self,
        group_id: i64,
        new_name: &str,
    ) -> Result<GroupSummary, AppRuntimeError> {
        self.with_database_mut(|db| db.rename_group(group_id, new_name))
    }

    pub(crate) fn delete_group(&self, group_id: i64) -> Result<bool, AppRuntimeError> {
        self.with_database_mut(|db| db.delete_group(group_id))
    }

    pub(crate) fn delete_empty_groups(&self) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.delete_empty_groups())
    }

    pub(crate) fn list_groups(&self) -> Result<Vec<GroupSummary>, AppRuntimeError> {
        self.with_database(|db| db.list_groups())
    }

    pub(crate) fn edit_group_membership(
        &self,
        edit: &GroupEdit,
        target_group_id: Option<i64>,
    ) -> Result<GroupChanges, AppRuntimeError> {
        self.with_database_mut(|db| db.edit_group_membership(edit, target_group_id))
    }

    pub(crate) fn apply_group_changes(
        &self,
        changes: &GroupChanges,
        reverse: bool,
    ) -> Result<(), AppRuntimeError> {
        self.with_database_mut(|db| db.apply_group_changes(changes, reverse))
    }

    pub(crate) fn assign_rows_to_group(
        &self,
        selection: &RowSelection,
        group_id: i64,
    ) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.assign_rows_to_group(selection, group_id))
    }

    pub(crate) fn ungroup_rows(&self, selection: &RowSelection) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.ungroup_rows(selection))
    }

    pub(crate) fn album_covers(
        &self, query: &RowQuery, mode: DedupeMode, keys: &[String], sort: SortMode,
    ) -> Result<Vec<Vec<(i64, bool)>>, AppRuntimeError> {
        self.with_filtered_query(|database| database.album_covers(query, mode, keys, sort))
    }

    pub(crate) fn filtered_group_counts(&self, query: &RowQuery) -> Result<Vec<(Option<i64>, u64)>, AppRuntimeError> {
        self.with_filtered_query(|db| db.filtered_group_counts(query))
    }

    pub(crate) fn get_group_members(
        &self,
        group_id: Option<i64>,
        offset: u64,
        limit: u32,
        sort: SortMode,
        query: Option<&RowQuery>,
    ) -> Result<RowPage, AppRuntimeError> {
        self.with_filtered_query(|db| db.group_members_page(group_id, offset, limit, sort, query))
    }
}

use super::types::ImageImportError;
use crate::db::SourceType;
use crate::fsx::{TemporaryFile, replace_output_file, unique_sibling_path};
use crate::pipeline::scan::SourceImage;
use crate::pipeline::{cancel, parallel};
use crate::storage::DataDirectory;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

struct StagedCopy {
    target: PathBuf,
    temporary: PathBuf,
    guard: TemporaryFile,
}

impl StagedCopy {
    fn prepare(
        directory: &DataDirectory,
        (source, relative): (&SourceImage, &str),
    ) -> std::io::Result<Self> {
        let target = directory.root().join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let temporary = unique_sibling_path(&target, "image-update");
        let guard = TemporaryFile::new(temporary.clone());
        fs::copy(&source.absolute_path, &temporary)?;
        Ok(Self {
            target,
            temporary,
            guard,
        })
    }

    fn replace(mut self) -> std::io::Result<()> {
        replace_output_file(&self.temporary, &self.target)?;
        self.guard.commit();
        Ok(())
    }
}

fn canonical_copy_path(path: &Path) -> Option<PathBuf> {
    let resolved = path.canonicalize().ok()?;
    #[cfg(windows)]
    let resolved = PathBuf::from(resolved.to_string_lossy().to_lowercase());
    Some(resolved)
}

fn separate_copy_roots<'a>(
    directory: &DataDirectory,
    scan_root: &Path,
    targets: impl Iterator<Item = &'a str>,
) -> bool {
    let Some(source) = canonical_copy_path(scan_root) else {
        return false;
    };
    let mut parents = HashSet::new();
    for relative in targets {
        let Some(parent) = Path::new(relative).parent() else {
            return false;
        };
        if !parents.insert(parent) {
            continue;
        }
        // 批次目录本身也可能是目录联接，不能只比较 files 根目录。
        let Some(stored) = canonical_copy_path(&directory.root().join(parent)) else {
            return false;
        };
        if source.starts_with(&stored) || stored.starts_with(&source) || cancel::is_requested() {
            return false;
        }
    }
    true
}

pub(super) fn refresh_stored_copies<'a>(
    directory: &DataDirectory,
    scan_root: &Path,
    jobs: impl ExactSizeIterator<Item = (&'a SourceImage, &'a str)> + Clone,
    mut completed: impl FnMut(&SourceImage, std::io::Result<()>),
) -> Option<()> {
    const MAX_ITEMS: usize = 24;
    const MAX_BYTES: u64 = 16 * 1024 * 1024;
    // 扫描库内目录时，后一个来源可能依赖上一个替换。先解析目录链接和相对路径。
    let independent = jobs.len() > 1
        && separate_copy_roots(directory, scan_root, jobs.clone().map(|(_, target)| target));
    let mut jobs = jobs.peekable();
    // 限制未替换的临时副本总量，超过预算的单文件独占一组。
    while let Some(first) = jobs.next() {
        let mut batch = Vec::with_capacity(MAX_ITEMS);
        let mut size = first.0.size;
        batch.push(first);
        while let Some((image, _)) = jobs.peek() {
            size = size.saturating_add(image.size);
            if size > MAX_BYTES || batch.len() >= MAX_ITEMS {
                break;
            }
            batch.push(jobs.next()?);
        }
        let staged = if independent && batch.len() > 1 {
            parallel::parallel_map_cancellable(
                batch.clone(),
                parallel::worker_count(batch.len()).min(4),
                cancel::flag(),
                |_, job| {
                    let meta = job.0.absolute_path.symlink_metadata().ok()?;
                    // 只读副本在取消后可能无法清理，保留逐个复制的行为。
                    if !meta.is_file() || meta.permissions().readonly() {
                        return None;
                    }
                    StagedCopy::prepare(directory, job).ok()
                },
                |_| {},
            )?
            .into_iter()
            .collect::<Option<Vec<_>>>()
        } else {
            None
        };
        // 任一项无法暂存时先释放整组临时副本，再按原顺序逐个复制。
        let mut ready = staged.unwrap_or_default().into_iter();
        for job in batch {
            if cancel::is_requested() {
                return None;
            }
            let file = ready
                .next()
                .map_or_else(|| StagedCopy::prepare(directory, job), Ok);
            completed(job.0, file.and_then(StagedCopy::replace));
        }
    }
    Some(())
}

pub(super) fn validate_rejected_directory(
    input: &Path,
    source_type: SourceType,
    rejected_root: &Path,
) -> Result<(), ImageImportError> {
    if source_type == SourceType::Archive {
        return Ok(());
    }
    let single_file = input.is_file();
    let input_root = if single_file {
        input.parent().unwrap_or(input)
    } else {
        input
    };
    let input_root = input_root
        .canonicalize()
        .unwrap_or_else(|_| input_root.to_owned());
    let rejected_root = rejected_root
        .canonicalize()
        .unwrap_or_else(|_| rejected_root.to_owned());
    let overlaps_input = if single_file {
        rejected_root == input_root
    } else {
        rejected_root == input_root || rejected_root.starts_with(&input_root)
    };
    if overlaps_input {
        return Err(ImageImportError::RejectedDirectoryInsideInput(
            rejected_root,
        ));
    }
    Ok(())
}

pub(super) fn move_rejected_image(
    image: &SourceImage,
    rejected_root: &Path,
) -> Result<PathBuf, std::io::Error> {
    let desired = rejected_root.join(&image.relative_path);
    if let Some(parent) = desired.parent() {
        fs::create_dir_all(parent)?;
    }
    if desired.is_file() && is_same_content(&image.absolute_path, &desired)? {
        let _ = fs::remove_file(&image.absolute_path);
        return Ok(desired);
    }
    let destination = unique_destination(&desired);
    if fs::rename(&image.absolute_path, &destination).is_err() {
        fs::copy(&image.absolute_path, &destination)?;
        if let Err(error) = fs::remove_file(&image.absolute_path) {
            let _ = fs::remove_file(&destination);
            return Err(error);
        }
    }
    Ok(destination)
}

pub(super) fn is_same_content(a: &Path, b: &Path) -> Result<bool, std::io::Error> {
    let meta_a = fs::metadata(a)?;
    let meta_b = fs::metadata(b)?;
    if meta_a.len() != meta_b.len() {
        return Ok(false);
    }
    Ok(fs::read(a)? == fs::read(b)?)
}

pub(super) fn unique_destination(desired: &Path) -> PathBuf {
    if !desired.exists() {
        return desired.to_owned();
    }
    let parent = desired.parent().unwrap_or_else(|| Path::new(""));
    let stem = desired
        .file_stem()
        .map(|value| value.to_string_lossy())
        .unwrap_or_default();
    let extension = desired.extension().map(|value| value.to_string_lossy());
    for suffix in 2_u64.. {
        let file_name = if let Some(extension) = &extension {
            format!("{stem}_{suffix}.{extension}")
        } else {
            format!("{stem}_{suffix}")
        };
        let candidate = parent.join(file_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!("u64 suffix space is exhaustive")
}

use super::image_paths::resolve_hash_candidate_path;
use std::io::{self, BufRead, Seek};
use std::path::Path;

use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, ImageReader};
use serde::Serialize;

use super::{DataDirectory, StorageError};
use crate::db::{Database, DatabaseError};
use crate::memory::DecodePermit;
use crate::pipeline::{parallel, png_rows};

const HASH_SIZE: usize = 8;
const DCT_SIZE: usize = 32;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerceptualHashProgress {
    pub processed: usize,
    pub total: usize,
    pub updated: usize,
    pub unreadable: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PerceptualHashBackfillOutcome {
    pub total: usize,
    pub updated: usize,
    pub unreadable: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimilarImageMatch {
    pub row_id: i64,
    pub distance: u32,
}

impl DataDirectory {
    pub fn backfill_perceptual_hashes(
        &self,
        progress: impl Fn(PerceptualHashProgress),
    ) -> Result<PerceptualHashBackfillOutcome, StorageError> {
        let mut database = self.open_database()?;
        let candidates = database.missing_perceptual_hashes()?;
        let total = candidates.len();
        if total == 0 {
            return Ok(PerceptualHashBackfillOutcome::default());
        }

        progress(PerceptualHashProgress {
            total,
            ..PerceptualHashProgress::default()
        });

        let results = parallel::parallel_map(
            candidates,
            parallel::worker_count(total),
            |_, candidate| {
                let hash = resolve_hash_candidate_path(self, &candidate)
                    .ok()
                    .and_then(|path| batch_phash(&path, || false));
                (candidate.row_id, hash)
            },
            |completed| {
                progress(PerceptualHashProgress {
                    processed: completed,
                    total,
                    updated: 0,
                    unreadable: 0,
                });
            },
        );

        let mut hashes = Vec::with_capacity(total);
        let mut unreadable = 0;
        for (row_id, hash) in results {
            match hash {
                Some(h) => hashes.push((row_id, h)),
                None => unreadable += 1,
            }
        }
        progress(PerceptualHashProgress {
            processed: total,
            total,
            updated: hashes.len(),
            unreadable,
        });

        database.update_perceptual_hashes(&hashes)?;
        Ok(PerceptualHashBackfillOutcome {
            total,
            updated: hashes.len(),
            unreadable,
        })
    }

    pub fn search_similar_images(
        &self,
        query_path: &Path,
        threshold: u32,
    ) -> Result<Vec<SimilarImageMatch>, StorageError> {
        let query_hash = compute_phash(query_path).map_err(StorageError::Io)?;
        let query_value = u64::from_str_radix(&query_hash, 16)
            .map_err(|e| StorageError::Io(io::Error::new(io::ErrorKind::InvalidData, e)))?;

        let database = self.open_database()?;
        let mut matches = Vec::new();
        visit_similar_images(&database, Some(query_value), threshold, |row_id, distance| {
            matches.push(SimilarImageMatch { row_id, distance });
        })?;

        matches.sort_by_key(|m| m.distance);
        Ok(matches)
    }
}

fn read_phash<R: BufRead + Seek>(
    mut source: ImageReader<R>,
    cancelled: impl FnOnce() -> bool,
) -> image::ImageResult<String> {
    if source.format() == Some(ImageFormat::Png) {
        let mut input = source.into_inner();
        if let Some(rows) = png_rows::open(&mut input)? {
            let _permit = DecodePermit::acquire_import(png_rows::frame_bytes(&rows));
            if cancelled() {
                return Err(io::Error::from(io::ErrorKind::Interrupted).into());
            }
            let sample = png_rows::hash_sample(rows, |_, _| {})?;
            return Ok(phash_of(&sample));
        }
        input.rewind()?;
        source = ImageReader::with_format(input, ImageFormat::Png);
    }

    let mut decoder = source.into_decoder()?;
    let _permit = DecodePermit::for_decoder(&mut decoder, false)?;
    if cancelled() {
        return Err(io::Error::from(io::ErrorKind::Interrupted).into());
    }
    Ok(phash_of(&DynamicImage::from_decoder(decoder)?))
}

pub(super) fn batch_phash(path: &Path, cancelled: impl FnOnce() -> bool) -> Option<String> {
    read_phash(ImageReader::open(path).ok()?, cancelled).ok()
}

pub(crate) fn compute_phash(path: &Path) -> Result<String, io::Error> {
    ImageReader::open(path)
        .map_err(image::ImageError::from)
        .and_then(|source| read_phash(source, || false))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub(crate) fn compute_phash_bytes(bytes: &[u8]) -> Result<String, io::Error> {
    let source = ImageReader::new(io::Cursor::new(bytes)).with_guessed_format()?;
    read_phash(source, || false)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub(crate) fn visit_similar_images(
    database: &Database,
    query: Option<u64>,
    threshold: u32,
    mut visit: impl FnMut(i64, u32),
) -> Result<(), DatabaseError> {
    database.visit_perceptual_hashes(|id, hash| {
        if let Some(query) = query
            && let Ok(stored) = u64::from_str_radix(hash, 16)
        {
            let distance = hamming_distance(query, stored);
            if distance <= threshold {
                visit(id, distance);
            }
        }
    })
}

pub(super) fn phash_of(img: &image::DynamicImage) -> String {
    let gray = img
        .resize_exact(DCT_SIZE as u32, DCT_SIZE as u32, FilterType::Triangle)
        .to_luma8();

    static COSINES: std::sync::LazyLock<[[f64; DCT_SIZE]; HASH_SIZE]> =
        std::sync::LazyLock::new(|| {
            std::array::from_fn(|frequency| {
                std::array::from_fn(|position| {
                    ((2.0 * position as f64 + 1.0) * frequency as f64 * std::f64::consts::PI
                        / (2.0 * DCT_SIZE as f64))
                        .cos()
                })
            })
        });

    let mut low_freq = [0.0_f64; HASH_SIZE * HASH_SIZE];
    let mut column = [0.0_f64; DCT_SIZE];
    for (u, horizontal) in COSINES.iter().enumerate() {
        for (y, row) in gray.as_raw().chunks_exact(DCT_SIZE).enumerate() {
            let mut sum = 0.0;
            for x in 0..DCT_SIZE {
                sum += f64::from(row[x]) * horizontal[x];
            }
            column[y] = sum;
        }
        for (v, vertical) in COSINES.iter().enumerate() {
            let mut sum = 0.0;
            for y in 0..DCT_SIZE {
                sum += column[y] * vertical[y];
            }
            low_freq[v * HASH_SIZE + u] = sum;
        }
    }

    let mut sorted = low_freq[1..].to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = sorted[sorted.len() / 2];

    let mut hash: u64 = 0;
    for (i, &value) in low_freq.iter().enumerate() {
        if value > median {
            hash |= 1_u64 << i;
        }
    }

    format!("{hash:016x}")
}

fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::db::{NewRow, SourceType};

    use super::*;

    #[test]
    fn phash_is_deterministic_and_16_hex_chars() {
        let temporary = TemporaryPhashDirectory::new();
        let img_path = create_test_png(&temporary.root, "test.png", 64, 64, [200, 100, 50]);

        let hash1 = compute_phash(&img_path).unwrap();
        let hash2 = compute_phash(&img_path).unwrap();

        assert_eq!(hash1, hash2);
        assert_eq!(hash1.len(), 16);
        assert!(hash1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn similar_images_have_low_hamming_distance() {
        let temporary = TemporaryPhashDirectory::new();
        let original = create_test_png(&temporary.root, "original.png", 128, 128, [200, 100, 50]);
        let similar = create_test_png(&temporary.root, "similar.png", 64, 64, [200, 100, 50]);
        let different = create_test_png(&temporary.root, "different.png", 128, 128, [10, 220, 180]);

        let hash_orig = compute_phash(&original).unwrap();
        let hash_sim = compute_phash(&similar).unwrap();
        let hash_diff = compute_phash(&different).unwrap();

        let orig_val = u64::from_str_radix(&hash_orig, 16).unwrap();
        let sim_val = u64::from_str_radix(&hash_sim, 16).unwrap();
        let diff_val = u64::from_str_radix(&hash_diff, 16).unwrap();

        let dist_similar = hamming_distance(orig_val, sim_val);
        let dist_different = hamming_distance(orig_val, diff_val);

        assert!(
            dist_similar < dist_different,
            "similar distance {dist_similar} should be less than different distance {dist_different}"
        );
    }

    #[test]
    fn backfill_computes_hashes_for_rows_with_readable_images() {
        let temporary = TemporaryPhashDirectory::new();
        let directory = DataDirectory::initialize(&temporary.data).unwrap();
        let img = create_test_png(&temporary.root, "image.png", 32, 32, [128, 128, 128]);

        let mut database = directory.open_database().unwrap();
        database
            .append_batch(
                SourceType::Folder,
                &temporary.root.to_string_lossy(),
                &[
                    NewRow {
                        source_ordinal: 1,
                        identity: "file:readable".into(),
                        image_path: Some(img.to_string_lossy().into_owned()),
                        ..NewRow::default()
                    },
                    NewRow {
                        source_ordinal: 2,
                        identity: "file:missing".into(),
                        image_path: Some(
                            temporary
                                .root
                                .join("missing.png")
                                .to_string_lossy()
                                .into_owned(),
                        ),
                        ..NewRow::default()
                    },
                ],
                |_| Ok(()),
            )
            .unwrap();
        drop(database);

        let events = Mutex::new(Vec::new());
        let outcome = directory
            .backfill_perceptual_hashes(|p| events.lock().unwrap().push(p))
            .unwrap();

        assert_eq!(outcome.total, 2);
        assert_eq!(outcome.updated, 1);
        assert_eq!(outcome.unreadable, 1);

        let database = directory.open_database().unwrap();
        let missing = database.missing_perceptual_hashes().unwrap();
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].row_id, 2);

        let all = database.all_perceptual_hashes().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].0, 1);
        assert_eq!(all[0].1.len(), 16);
    }

    #[test]
    fn search_finds_similar_images_within_threshold() {
        let temporary = TemporaryPhashDirectory::new();
        let directory = DataDirectory::initialize(&temporary.data).unwrap();
        let img = create_test_png(&temporary.root, "stored.png", 64, 64, [200, 100, 50]);
        let query = create_test_png(&temporary.root, "query.png", 32, 32, [200, 100, 50]);

        let mut database = directory.open_database().unwrap();
        let phash = compute_phash(&img).unwrap();
        database
            .append_batch(
                SourceType::Folder,
                &temporary.root.to_string_lossy(),
                &[NewRow {
                    source_ordinal: 1,
                    identity: "file:stored".into(),
                    image_path: Some(img.to_string_lossy().into_owned()),
                    perceptual_hash: Some(phash),
                    ..NewRow::default()
                }],
                |_| Ok(()),
            )
            .unwrap();
        drop(database);

        let matches = directory.search_similar_images(&query, 10).unwrap();
        assert!(!matches.is_empty());
        assert_eq!(matches[0].row_id, 1);
    }

    fn create_test_png(dir: &Path, name: &str, w: u32, h: u32, color: [u8; 3]) -> PathBuf {
        fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        let mut img = image::RgbImage::new(w, h);
        for pixel in img.pixels_mut() {
            *pixel = image::Rgb(color);
        }
        img.save(&path).unwrap();
        path
    }

    struct TemporaryPhashDirectory {
        root: PathBuf,
        data: PathBuf,
    }

    impl TemporaryPhashDirectory {
        fn new() -> Self {
            let parent = Path::new(r"D:\Agent\Agent_temp");
            let parent = if parent.is_dir() {
                parent.to_owned()
            } else {
                std::env::temp_dir()
            };
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock should be valid")
                .as_nanos();
            let root = parent.join(format!(
                "smart-spreadsheet-phash-{}-{nonce}",
                std::process::id()
            ));
            Self {
                data: root.join("data"),
                root,
            }
        }
    }

    impl Drop for TemporaryPhashDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

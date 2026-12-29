use std::{env, fs::File, path::Path, time::Instant};

use rusqlite::{Connection, OpenFlags};
use serde_json::json;
use sha2::{Digest, Sha256};
use smart_spreadsheet_lib::db::{
    Database, DedupeMode, NewRow, RowQuery, RowSelection, SortMode, SourceType, TagMatchMode,
};

fn seed(path: &Path, count: u32) {
    assert!((1_000..=1_000_000).contains(&count));
    File::create_new(path).unwrap();
    let mut db = Database::open(path).unwrap();
    let positive = "masterpiece, detailed background, soft shadows, cinematic lighting, 海边, long hair, looking at viewer, intricate details, ".repeat(11);
    for first in (1..=count).step_by(5000) {
        let rows: Vec<_> = (first..=count.min(first + 4999))
            .map(|id| {
                let artist = format!("artist:painter{:04}", id % 997);
                NewRow {
                    source_ordinal: id,
                    identity: format!("file:fixture/{id}.png"),
                    image_path: Some(format!("fixture/{id}.png")),
                    image_width: Some(1024),
                    image_height: Some(1536),
                    positive_prompt: Some(format!("{artist}, {positive}scene {}", id % 3001)),
                    character_prompt: Some("white dress, blue eyes, silver hair, ".repeat(8)),
                    negative_prompt: Some("lowres, blurry, bad anatomy, ".repeat(8)),
                    artists: Some(artist),
                    content_hash: Some(format!("{id:064x}")),
                    note: (id % 19 == 0).then(|| "Review later".into()),
                    ..Default::default()
                }
            })
            .collect();
        let result = db
            .append_batch(SourceType::Folder, "fixture", &rows, |_| Ok(()))
            .unwrap();
        assert_eq!(result.added as usize, rows.len());
    }
    for (step, name) in [(1, "常用"), (2, "精选"), (97, "稀有")] {
        let ids: Vec<_> = (step as i64..=count as i64).step_by(step).collect();
        db.add_tags_to_rows(&ids, &[name.to_string()]).unwrap();
    }
    let group = db.create_group("scenery").unwrap();
    db.assign_rows_to_group(
        &RowSelection::Explicit {
            row_ids: (3..=count as i64).step_by(3).collect(),
        },
        group.id,
    )
    .unwrap();
    db.verify_integrity().unwrap();
    drop(db);
    let conn = Connection::open(path).unwrap();
    conn.execute_batch("CREATE TABLE perf_fixture_v1(n INTEGER);")
        .unwrap();
    conn.execute("INSERT INTO perf_fixture_v1 VALUES (?)", [count])
        .unwrap();
    println!("{}", json!({"seed": count, "errors": 0}));
}

fn measure_page(db: &mut Database, name: &str, query: &RowQuery, sort: SortMode, n: u64) {
    let start = Instant::now();
    let result = db.query_rows_sorted(query, sort).unwrap();
    let bytes = serde_json::to_vec(&result.rows).unwrap();
    let us = start.elapsed().as_micros();
    let total = match name {
        "tags" | "tags_deep" => n / 2,
        "sparse" => n / 97,
        "groups" => n - n / 3 + 1,
        "artists" => 997,
        "exact_id" => 1,
        "first_search" => 1 + (n - 42) / 997,
        "miss" => 0,
        "number" => (1..=n)
            .filter(|id| {
                [*id, *id % 997, *id % 3001]
                    .iter()
                    .any(|number| number.to_string().contains("888"))
            })
            .count() as u64,
        _ => n,
    };
    assert_eq!(result.total_count, total, "{name}");
    let expected = result
        .total_count
        .saturating_sub(query.offset)
        .min(query.limit.into());
    assert_eq!(result.rows.len() as u64, expected);
    println!(
        "{}",
        json!({
            "name": name, "us": us, "total": result.total_count, "rows": result.rows.len(),
            "bytes": bytes.len(), "sha256": format!("{:x}", Sha256::digest(&bytes))
        })
    );
}

fn run(path: &Path) {
    use SortMode::{RecentlyUpdated, TimeAsc, TimeDesc};
    let n: u64 = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .unwrap()
        .query_row("SELECT n FROM perf_fixture_v1", [], |r| r.get::<_, u32>(0))
        .unwrap()
        .into();
    let start = Instant::now();
    let mut db = Database::open(path).unwrap();
    let count = db.library_summary().unwrap().row_count;
    assert_eq!(count, n);
    println!(
        "{}",
        json!({"name": "open", "us": start.elapsed().as_micros(), "total": count})
    );
    let base = RowQuery {
        offset: 0,
        limit: 200,
        tags: vec![],
        tag_mode: TagMatchMode::And,
        dedupe: DedupeMode::None,
        single_artist_only: false,
        artist_filter: String::new(),
        has_vibe: false,
        untagged_only: false,
        filters: vec![],
        group_view: false,
        hide_grouped: false,
        search: String::new(),
    };
    let page = |db: &mut Database, name: &str, query: &RowQuery, sort| {
        measure_page(db, name, query, sort, n)
    };
    let deep = RowQuery {
        offset: n - 200,
        ..base.clone()
    };
    page(&mut db, "first", &base, TimeAsc);
    page(
        &mut db,
        "next",
        &RowQuery {
            offset: 200,
            ..base.clone()
        },
        TimeAsc,
    );
    page(&mut db, "deep", &deep, TimeAsc);
    page(&mut db, "reverse", &deep, TimeDesc);
    page(&mut db, "recent", &base, RecentlyUpdated);
    page(&mut db, "recent_deep", &deep, RecentlyUpdated);
    let id = n as i64 - 21;
    let start = Instant::now();
    let position = db
        .bookmark_position(&base, TimeAsc, DedupeMode::None, None, &[-1, id])
        .unwrap();
    assert_eq!(position, Some((id, id - 1)));
    println!(
        "{}",
        json!({"name":"bookmark", "us":start.elapsed().as_micros(), "position":position})
    );
    let start = Instant::now();
    let index = db.row_index_by_id_sorted(id, TimeDesc).unwrap();
    assert_eq!(index, 21);
    println!(
        "{}",
        json!({"name":"locate", "us":start.elapsed().as_micros(), "position":index})
    );
    let tagged = RowQuery {
        tags: vec!["常用".into(), "精选".into()],
        ..base.clone()
    };
    page(&mut db, "tags", &tagged, TimeAsc);
    page(
        &mut db,
        "tags_deep",
        &RowQuery {
            offset: n / 2 - 200,
            ..tagged
        },
        TimeDesc,
    );
    page(
        &mut db,
        "sparse",
        &RowQuery {
            tags: vec!["稀有".into()],
            ..base.clone()
        },
        TimeAsc,
    );
    page(
        &mut db,
        "groups",
        &RowQuery {
            group_view: true,
            ..base.clone()
        },
        TimeAsc,
    );
    page(
        &mut db,
        "artists",
        &RowQuery {
            dedupe: DedupeMode::Artists,
            ..base.clone()
        },
        TimeAsc,
    );
    page(
        &mut db,
        "prompt",
        &RowQuery {
            dedupe: DedupeMode::PositivePrompt,
            ..base.clone()
        },
        TimeAsc,
    );
    for (name, search) in [
        ("exact_id", "#888"),
        ("first_search", "painter0042"),
        ("miss", "not-in-fixture"),
        ("common", "white dress"),
        ("fallback", "dress 海边"),
        ("chinese", "海边"),
        ("number", "888"),
    ] {
        page(
            &mut db,
            name,
            &RowQuery {
                search: search.into(),
                ..base.clone()
            },
            TimeAsc,
        );
    }
    let start = Instant::now();
    assert_eq!(db.update_note(id, "unique edited note").unwrap(), 1);
    db.bump_data_version();
    let edited = db
        .query_rows(&RowQuery {
            search: "unique edited note".into(),
            ..base
        })
        .unwrap();
    assert_eq!(edited.total_count, 1);
    assert_eq!(edited.rows[0].id, id);
    println!(
        "{}",
        json!({"name":"edit_search", "us":start.elapsed().as_micros(), "id":id})
    );
    let rows: Vec<_> = (1..=64)
        .map(|index| NewRow {
            source_ordinal: index,
            identity: format!("file:append/{index}"),
            content_hash: Some(format!(
                "{:064x}",
                if index % 2 == 0 {
                    n + u64::from(index)
                } else {
                    index.into()
                }
            )),
            ..Default::default()
        })
        .collect();
    let ids: Vec<_> = rows.iter().map(|r| r.identity.clone()).collect();
    let hashes: Vec<_> = rows
        .iter()
        .map(|r| r.content_hash.clone().unwrap())
        .collect();
    let start = Instant::now();
    let existing = db.existing_identities(&ids).unwrap();
    let duplicates = db.existing_content_hashes(&hashes).unwrap();
    assert!(existing.is_empty());
    assert_eq!(duplicates.len(), 32);
    let probe_us = start.elapsed().as_micros();
    let result = db
        .append_batch(SourceType::Folder, "append", &rows, |_| Ok(()))
        .unwrap();
    let us = start.elapsed().as_micros();
    assert_eq!((result.added, result.skipped_content), (32, 32));
    assert_eq!(db.library_summary().unwrap().row_count, n + 32);
    println!(
        "{}",
        json!({"name":"lookup", "us":probe_us, "existing":duplicates.len()})
    );
    println!(
        "{}",
        json!({"name":"lookup_and_append", "us":us, "added":result.added, "skipped":result.skipped_content, "errors":0})
    );
}

fn main() {
    let args: Vec<_> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("seed") if args.len() == 4 => seed(Path::new(&args[2]), args[3].parse().unwrap()),
        Some("run") if args.len() == 3 => {
            let source = Path::new(&args[2]);
            let copy = source.with_extension(format!("trial-{}.sqlite", std::process::id()));
            let mut output = File::create_new(&copy).unwrap();
            std::io::copy(&mut File::open(source).unwrap(), &mut output).unwrap();
            drop(output);
            run(&copy);
            std::fs::remove_file(copy).unwrap();
        }
        _ => panic!("usage: library_load seed NEW_DB ROW_COUNT | run FIXTURE"),
    }
}

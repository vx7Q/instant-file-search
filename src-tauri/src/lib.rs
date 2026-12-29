//! Instant File Search — Rust backend.
//!
//! Responsibilities:
//! * index files from the user's Desktop, Documents and Downloads folders on a
//!   background thread;
//! * fuzzy-search that in-memory index with `nucleo-matcher`;
//! * open a selected file with the operating system's default application;
//! * keep the borderless launcher window anchored at the top-centre of the
//!   primary monitor while its size changes.

use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, RwLock, RwLockReadGuard, RwLockWriteGuard,
    },
    time::{Duration, Instant},
};

use jwalk::WalkDir;
use nucleo_matcher::{
    pattern::{AtomKind, CaseMatching, Normalization, Pattern},
    Config, Matcher, Utf32Str,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, WebviewWindow};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// Idle "pill" size in logical pixels. Keep in sync with `src/main.js`.
const IDLE_WIDTH: f64 = 196.0;
const IDLE_HEIGHT: f64 = 38.0;

/// Smallest/largest sizes accepted by the `resize_window` command.
const MIN_WINDOW_WIDTH: f64 = 120.0;
const MAX_WINDOW_WIDTH: f64 = 1_200.0;
const MIN_WINDOW_HEIGHT: f64 = 32.0;
const MAX_WINDOW_HEIGHT: f64 = 900.0;

/// Gap between the top of the monitor work area and the launcher.
const TOP_MARGIN: f64 = 12.0;

/// Maximum number of results returned to the UI.
const MAX_RESULTS: usize = 8;

/// While scanning, batches are published to the searchable index at least this
/// often so the UI can show progress and searches can run before indexing ends.
const PUBLISH_BATCH: usize = 600;
const PUBLISH_INTERVAL: Duration = Duration::from_millis(300);

/// Optional, semicolon-separated extra directories to scan on Windows
/// (`;`-separated on all platforms via `std::env::split_paths`), for example:
/// `IFS_EXTRA_SCAN_ROOTS=D:\Projects;E:\Archive`.
const EXTRA_ROOTS_ENV: &str = "IFS_EXTRA_SCAN_ROOTS";

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct FileEntry {
    /// File name including its extension, e.g. `Q4 Report.pdf`.
    name: String,
    /// Full absolute path; also used as the unique identifier of a result.
    path: String,
    /// Full parent directory path.
    parent: String,
    /// Lower-case extension without the dot (`pdf`, `png`, …), or empty.
    ext: String,
}

struct AppState {
    /// Live index. The background scanner appends to it in batches; searches
    /// take a short read lock, and heavy matching runs on a blocking thread.
    index: Arc<RwLock<Vec<FileEntry>>>,
    scanning: Arc<AtomicBool>,
    roots: Vec<PathBuf>,
    root_labels: Vec<String>,
    root_paths: Vec<String>,
}

impl AppState {
    fn new(roots: Vec<PathBuf>) -> Self {
        let root_labels = roots.iter().map(|root| root_label(root)).collect();
        let root_paths = roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect();
        Self {
            index: Arc::new(RwLock::new(Vec::new())),
            scanning: Arc::new(AtomicBool::new(true)),
            roots,
            root_labels,
            root_paths,
        }
    }

    fn snapshot_status(&self) -> IndexStatus {
        IndexStatus {
            files_indexed: read_index(&self.index).len(),
            scanning: self.scanning.load(Ordering::SeqCst),
            roots: self.root_labels.clone(),
            root_paths: self.root_paths.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IndexStatus {
    files_indexed: usize,
    scanning: bool,
    /// Short labels such as `Desktop`, `Documents`, `Downloads`, `D:`.
    roots: Vec<String>,
    /// Full folder paths, useful for tooltips.
    root_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchResult {
    name: String,
    path: String,
    parent: String,
    ext: String,
    score: u32,
    /// True when every query word matched inside the file name itself.
    name_matched: bool,
    /// Grapheme indices in `name` matched by the query, for highlighting.
    match_indices: Vec<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchResponse {
    results: Vec<SearchResult>,
    total_matches: usize,
}

#[derive(Debug, Clone, Copy)]
struct Candidate {
    idx: usize,
    score: u32,
    name_matched: bool,
}

// ---------------------------------------------------------------------------
// Index configuration
// ---------------------------------------------------------------------------

fn read_index(lock: &RwLock<Vec<FileEntry>>) -> RwLockReadGuard<'_, Vec<FileEntry>> {
    // A panic in another thread must not take the launcher down permanently.
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write_index(lock: &RwLock<Vec<FileEntry>>) -> RwLockWriteGuard<'_, Vec<FileEntry>> {
    lock.write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Returns the folders that should be scanned at startup:
/// Desktop, Documents and Downloads, plus any extra directories listed in the
/// `IFS_EXTRA_SCAN_ROOTS` environment variable.
///
/// To include whole drives permanently, add `PathBuf::from("C:/")` and/or
/// `PathBuf::from("D:/")` to `candidates` (see README for the trade-offs).
fn collect_scan_roots() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = [
        dirs::desktop_dir(),
        dirs::document_dir(),
        dirs::download_dir(),
    ]
    .into_iter()
    .flatten()
    .collect();

    if let Some(extra) = std::env::var_os(EXTRA_ROOTS_ENV) {
        candidates
            .extend(std::env::split_paths(&extra).filter(|path| !path.as_os_str().is_empty()));
    }

    normalize_roots(candidates)
}

/// Drops folders that do not exist, removes duplicates and drops nested roots
/// when a parent folder (for example `C:\`) is already being scanned. This
/// prevents duplicate search results.
fn normalize_roots(candidates: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut entries: Vec<(PathBuf, PathBuf)> = candidates
        .into_iter()
        .filter(|path| path.is_dir())
        .map(|path| {
            let key = comparison_key(&path);
            (path, key)
        })
        .collect();

    entries.sort_by_key(|(_, key)| key.components().count());

    let mut accepted: Vec<PathBuf> = Vec::new();
    let mut roots: Vec<PathBuf> = Vec::new();
    for (path, key) in entries {
        if accepted.iter().any(|existing| key.starts_with(existing)) {
            continue;
        }
        accepted.push(key);
        roots.push(path);
    }
    roots
}

/// Canonical, lower-case-on-Windows form of a path used only for comparisons.
fn comparison_key(path: &Path) -> PathBuf {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = resolved.to_string_lossy().into_owned();
    if let Some(stripped) = text.strip_prefix(r"\\?\") {
        if stripped.as_bytes().get(1) == Some(&b':') {
            text = stripped.to_owned();
        }
    }
    #[cfg(windows)]
    {
        text = text.to_lowercase();
    }
    PathBuf::from(text)
}

fn root_label(root: &Path) -> String {
    if let Some(name) = root.file_name().and_then(|name| name.to_str()) {
        if !name.is_empty() {
            return name.to_owned();
        }
    }
    let display = root.display().to_string();
    let trimmed = display.trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        display
    } else {
        trimmed.to_owned()
    }
}

// ---------------------------------------------------------------------------
// Background indexing
// ---------------------------------------------------------------------------

/// Spawns the indexer thread. It walks each root with `jwalk` (parallel
/// directory traversal), appends files to the shared index in small batches and
/// emits `index-progress` events. It never blocks Tauri's main thread.
fn spawn_index_scan(handle: AppHandle) {
    let (index, scanning, roots) = {
        let state = handle.state::<AppState>();
        (
            Arc::clone(&state.index),
            Arc::clone(&state.scanning),
            state.roots.clone(),
        )
    };

    let worker = handle.clone();
    let thread_index = Arc::clone(&index);
    let thread_scanning = Arc::clone(&scanning);
    let thread_roots = roots.clone();
    let result = std::thread::Builder::new()
        .name("file-indexer".into())
        .spawn(move || {
            let mut batch: Vec<FileEntry> = Vec::with_capacity(PUBLISH_BATCH);
            let mut last_publish = Instant::now();
            #[cfg(debug_assertions)]
            let thread_started = Instant::now();

            {
                let mut files = write_index(&thread_index);
                files.clear();
                files.reserve(1_024);
            }

            for root in &thread_roots {
                for entry in WalkDir::new(root).skip_hidden(true).follow_links(false) {
                    let Ok(entry) = entry else {
                        continue;
                    };
                    if !entry.file_type().is_file() {
                        continue;
                    }

                    let path = entry.path();
                    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                        continue;
                    };
                    let Some(path_str) = path.to_str() else {
                        continue;
                    };

                    // Skip Microsoft Office owner/lock files (`~$document.docx`).
                    if name.starts_with("~$") {
                        continue;
                    }

                    let parent = path
                        .parent()
                        .map(|parent| parent.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let ext = path
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .map(str::to_ascii_lowercase)
                        .unwrap_or_default();

                    batch.push(FileEntry {
                        name: name.to_owned(),
                        path: path_str.to_owned(),
                        parent,
                        ext,
                    });

                    if batch.len() >= PUBLISH_BATCH || last_publish.elapsed() >= PUBLISH_INTERVAL {
                        publish_batch(&worker, &thread_index, &thread_roots, &mut batch, true);
                        last_publish = Instant::now();
                    }
                }
            }

            publish_batch(&worker, &thread_index, &thread_roots, &mut batch, false);
            thread_scanning.store(false, Ordering::SeqCst);
            let _ = worker.emit(
                "index-progress",
                make_status(&thread_index, false, &thread_roots),
            );

            #[cfg(debug_assertions)]
            eprintln!(
                "[Instant File Search] indexed {} files from {} folder(s) in {:?}",
                read_index(&thread_index).len(),
                thread_roots.len(),
                thread_started.elapsed()
            );
        });

    if let Err(error) = result {
        eprintln!("[Instant File Search] could not start indexer thread: {error}");
        scanning.store(false, Ordering::SeqCst);
        let status = make_status(&index, false, &roots);
        let _ = handle.emit("index-progress", status);
    }
}

fn publish_batch(
    handle: &AppHandle,
    index: &RwLock<Vec<FileEntry>>,
    roots: &[PathBuf],
    batch: &mut Vec<FileEntry>,
    still_scanning: bool,
) {
    if batch.is_empty() {
        return;
    }
    {
        let mut files = write_index(index);
        files.append(batch);
    }
    let status = make_status(index, still_scanning, roots);
    let _ = handle.emit("index-progress", status);
}

fn make_status(index: &RwLock<Vec<FileEntry>>, scanning: bool, roots: &[PathBuf]) -> IndexStatus {
    IndexStatus {
        files_indexed: read_index(index).len(),
        scanning,
        roots: roots.iter().map(|root| root_label(root)).collect(),
        root_paths: roots
            .iter()
            .map(|root| root.to_string_lossy().into_owned())
            .collect(),
    }
}

// ---------------------------------------------------------------------------
// Fuzzy search
// ---------------------------------------------------------------------------

/// Searches the index for `raw_query`.
///
/// Each whitespace-separated word must match (fuzzy, smart-case). A file is
/// first matched against its name; if that fails, the full path is tried so
/// queries such as `desktop invoice` also work. Name matches always rank above
/// path-only matches. Only the top [`MAX_RESULTS`] entries are fully built.
fn search_index(index: &RwLock<Vec<FileEntry>>, raw_query: &str) -> SearchResponse {
    let query = raw_query.trim();
    if query.is_empty() {
        return SearchResponse {
            results: Vec::new(),
            total_matches: 0,
        };
    }

    // `Pattern::new` treats the query literally (no fzf-style `!`, `'`, `^`
    // syntax) while still splitting it into words and matching each fuzzily.
    let pattern = Pattern::new(
        query,
        CaseMatching::Smart,
        Normalization::Smart,
        AtomKind::Fuzzy,
    );
    if pattern.atoms.is_empty() {
        return SearchResponse {
            results: Vec::new(),
            total_matches: 0,
        };
    }

    let files = read_index(index);
    if files.is_empty() {
        return SearchResponse {
            results: Vec::new(),
            total_matches: 0,
        };
    }

    let mut name_matcher = Matcher::new(Config::DEFAULT);
    let mut path_matcher = Matcher::new(Config::DEFAULT.match_paths());
    let mut buffer: Vec<char> = Vec::with_capacity(256);
    let mut candidates: Vec<Candidate> = Vec::new();

    for (idx, file) in files.iter().enumerate() {
        let name_score = pattern.score(Utf32Str::new(&file.name, &mut buffer), &mut name_matcher);
        let (name_matched, score) = match name_score {
            Some(score) => (true, score),
            None => {
                match pattern.score(Utf32Str::new(&file.path, &mut buffer), &mut path_matcher) {
                    Some(score) => (false, score),
                    None => continue,
                }
            }
        };
        candidates.push(Candidate {
            idx,
            score,
            name_matched,
        });
    }

    let total_matches = candidates.len();
    candidates.sort_unstable_by(|a, b| {
        b.name_matched
            .cmp(&a.name_matched)
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| {
                let a_file = &files[a.idx];
                let b_file = &files[b.idx];
                // Prefer the shallowest folder, then alphabetical order, so
                // ranking is deterministic for equally good matches.
                a_file
                    .path
                    .len()
                    .cmp(&b_file.path.len())
                    .then_with(|| a_file.path.cmp(&b_file.path))
            })
    });
    candidates.truncate(MAX_RESULTS);

    let results = candidates
        .into_iter()
        .map(|candidate| {
            let file = &files[candidate.idx];
            let mut match_indices: Vec<u32> = Vec::new();
            if candidate.name_matched {
                // Nucleo appends indices for every pattern word; sort + dedup
                // gives the set of grapheme positions to highlight.
                let _ = pattern.indices(
                    Utf32Str::new(&file.name, &mut buffer),
                    &mut name_matcher,
                    &mut match_indices,
                );
                match_indices.sort_unstable();
                match_indices.dedup();
            }
            SearchResult {
                name: file.name.clone(),
                path: file.path.clone(),
                parent: file.parent.clone(),
                ext: file.ext.clone(),
                score: candidate.score,
                name_matched: candidate.name_matched,
                match_indices,
            }
        })
        .collect();

    SearchResponse {
        results,
        total_matches,
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// `search_files(query)` — fuzzy-searches the index and returns the top 8
/// matches plus the total match count. Runs off the main thread.
#[tauri::command]
async fn search_files(query: String, state: State<'_, AppState>) -> Result<SearchResponse, String> {
    let index = Arc::clone(&state.index);
    tauri::async_runtime::spawn_blocking(move || search_index(&index, &query))
        .await
        .map_err(|error| format!("Search failed: {error}"))
}

/// `open_file(path)` — opens an indexed file with the system default app.
///
/// Only paths that exist in the index are accepted, so a compromised frontend
/// cannot use this command to launch arbitrary files or URLs.
#[tauri::command]
async fn open_file(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let is_indexed = {
        let files = read_index(&state.index);
        files.iter().any(|entry| entry.path == path)
    };
    if !is_indexed {
        return Err("That file is not in the current search index.".into());
    }

    let file_path = PathBuf::from(&path);
    if !file_path.is_file() {
        return Err("The file no longer exists. It may have been moved or deleted.".into());
    }

    tauri::async_runtime::spawn_blocking(move || opener::open(&file_path))
        .await
        .map_err(|error| format!("Could not open the file: {error}"))?
        .map_err(|error| format!("Could not open the file: {error}"))
}

/// `resize_window(width, height)` — resizes the launcher in logical pixels and
/// re-anchors it at the top-centre of the primary monitor's work area.
#[tauri::command]
fn resize_window(window: WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    if !width.is_finite() || !height.is_finite() {
        return Err("Window size must be finite.".into());
    }
    let width = width.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
    let height = height.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
    apply_window_bounds(&window, width, height).map_err(|error| error.to_string())
}

/// `get_index_status()` — current indexed-file count, scan state and roots.
#[tauri::command]
fn get_index_status(state: State<'_, AppState>) -> IndexStatus {
    state.snapshot_status()
}

/// `focus_window()` — focuses the launcher (used when expanding from the
/// global shortcut).
#[tauri::command]
fn focus_window(window: WebviewWindow) -> Result<(), String> {
    window.set_focus().map_err(|error| error.to_string())
}

// ---------------------------------------------------------------------------
// Window geometry
// ---------------------------------------------------------------------------

fn apply_window_bounds(window: &WebviewWindow, width: f64, height: f64) -> tauri::Result<()> {
    window.set_size(LogicalSize::new(width, height))?;

    let monitor = match window.primary_monitor()? {
        Some(monitor) => Some(monitor),
        None => window.current_monitor()?,
    };

    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let work_area = monitor.work_area();
        let physical_width = (width * scale).round() as i32;
        let horizontal_margin = (work_area.size.width as i32 - physical_width) / 2;
        let x = work_area.position.x + horizontal_margin.max(0);
        let y = work_area.position.y + (TOP_MARGIN * scale).round() as i32;
        window.set_position(PhysicalPosition::new(x, y))?;
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Global shortcut
// ---------------------------------------------------------------------------

/// Registers `Alt + Space`. Registration is done from an async task so a
/// conflicting shortcut is logged instead of aborting app startup; the idle
/// pill remains clickable in that case.
fn register_global_shortcut(handle: &AppHandle) {
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let shortcut = Shortcut::new(Some(Modifiers::ALT), Code::Space);
        let result = handle
            .global_shortcut()
            .on_shortcut(shortcut, |app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    let _ = app.emit("toggle-search", ());
                }
            });
        if let Err(error) = result {
            eprintln!(
                "[Instant File Search] Alt+Space is unavailable ({error}); click the pill instead."
            );
        }
    });
}

// ---------------------------------------------------------------------------
// App entry point
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // The plugin is registered with no shortcuts here; the shortcut is
        // added in `setup` so a registration conflict cannot abort startup.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            search_files,
            open_file,
            resize_window,
            get_index_status,
            focus_window
        ])
        .setup(|app| {
            let roots = collect_scan_roots();
            app.manage(AppState::new(roots));

            let window = app
                .get_webview_window("main")
                .expect("the main window is declared in tauri.conf.json");

            // Position at the top-centre before showing to avoid a visible jump.
            apply_window_bounds(&window, IDLE_WIDTH, IDLE_HEIGHT)?;

            // Tell the frontend when focus leaves the launcher so it can collapse.
            let blur_handle = app.handle().clone();
            window.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Focused(false)) {
                    let _ = blur_handle.emit("window-blur", ());
                }
            });

            window.show()?;

            register_global_shortcut(app.handle());
            spawn_index_scan(app.handle().clone());

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Instant File Search");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str) -> FileEntry {
        let path_ref = Path::new(path);
        FileEntry {
            name: path_ref.file_name().unwrap().to_string_lossy().into_owned(),
            path: path.to_owned(),
            parent: path_ref.parent().unwrap().to_string_lossy().into_owned(),
            ext: path_ref
                .extension()
                .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default(),
        }
    }

    fn index_of(paths: &[&str]) -> RwLock<Vec<FileEntry>> {
        RwLock::new(paths.iter().map(|path| entry(path)).collect())
    }

    #[test]
    fn empty_query_returns_nothing() {
        let index = index_of(&[r"C:\Users\User\Desktop\report.pdf"]);
        let response = search_index(&index, "   ");
        assert!(response.results.is_empty());
        assert_eq!(response.total_matches, 0);
    }

    #[test]
    fn matches_file_names_fuzzily_and_highlights_indices() {
        let index = index_of(&[
            r"C:\Users\User\Desktop\Quarterly Report 2026.pdf",
            r"C:\Users\User\Documents\invoice-0042.docx",
            r"C:\Users\User\Downloads\vacation.png",
        ]);
        let response = search_index(&index, "qrrpt");
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].name, "Quarterly Report 2026.pdf");
        assert!(response.results[0].name_matched);
        assert!(!response.results[0].match_indices.is_empty());
    }

    #[test]
    fn multi_word_queries_require_every_word() {
        let index = index_of(&[
            r"C:\Users\User\Desktop\Q4 Report Final.docx",
            r"C:\Users\User\Desktop\Q4 Budget Final.xlsx",
        ]);
        let response = search_index(&index, "q4 report");
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].name, "Q4 Report Final.docx");
    }

    #[test]
    fn falls_back_to_full_path_for_directory_words() {
        let index = index_of(&[
            r"C:\Users\User\Desktop\budget.xlsx",
            r"C:\Users\User\Downloads\budget.xlsx",
        ]);
        let response = search_index(&index, "desktop budget");
        assert_eq!(response.results.len(), 1);
        assert_eq!(
            response.results[0].path,
            r"C:\Users\User\Desktop\budget.xlsx"
        );
        assert!(!response.results[0].name_matched);
    }

    #[test]
    fn name_matches_rank_before_path_only_matches() {
        let index = index_of(&[
            r"C:\Users\User\Downloads\report\archive-notes.txt",
            r"C:\Users\User\Documents\report.pdf",
        ]);
        let response = search_index(&index, "report");
        assert_eq!(response.results.len(), 2);
        assert_eq!(response.results[0].name, "report.pdf");
        assert!(response.results[0].name_matched);
        assert!(!response.results[1].name_matched);
    }

    #[test]
    fn returns_at_most_eight_results_but_reports_total() {
        let paths: Vec<String> = (0..20)
            .map(|i| format!(r"C:\Users\User\Documents\notes-{i:02}.txt"))
            .collect();
        let refs: Vec<&str> = paths.iter().map(String::as_str).collect();
        let index = index_of(&refs);
        let response = search_index(&index, "notes");
        assert_eq!(response.results.len(), MAX_RESULTS);
        assert_eq!(response.total_matches, 20);
    }

    #[test]
    fn nested_roots_are_removed_when_parent_is_scanned() {
        let base = std::env::temp_dir().join(format!("ifs-root-test-{}", std::process::id()));
        let child = base.join("Desktop");
        std::fs::create_dir_all(&child).unwrap();
        let roots = normalize_roots(vec![child.clone(), base.clone(), base.clone()]);
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0], base);
        let _ = std::fs::remove_dir_all(&base);
    }
}

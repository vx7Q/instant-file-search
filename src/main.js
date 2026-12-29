/* ==========================================================================
   Instant File Search — frontend controller
   Vanilla JavaScript, no bundler or framework required.
   ========================================================================== */

(() => {
  "use strict";

  // Keep these sizes in sync with src-tauri/tauri.conf.json and lib.rs.
  const IDLE_WIDTH = 196;
  const IDLE_HEIGHT = 38;
  const EXPANDED_WIDTH = 620;
  const EXPLICIT_HEIGHT = 528; // max panel height is 517px, plus a little slack
  const MORPH_MS = 320;
  const SEARCH_DEBOUNCE_MS = 28;
  const MAX_RESULTS = 8;

  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke?.bind(tauri.core);
  const listen = tauri?.event?.listen?.bind(tauri.event);
  const reduceMotion = window.matchMedia?.(
    "(prefers-reduced-motion: reduce)",
  ).matches;

  // ---------------------------------------------------------------------
  // DOM references
  // ---------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const els = {
    app: $("app"),
    island: $("island"),
    idleView: $("idle-view"),
    idleCount: $("idle-count"),
    expandedView: $("expanded-view"),
    searchInput: $("search-input"),
    clearButton: $("clear-button"),
    resultsLabel: $("results-label"),
    rootsLabel: $("roots-label"),
    resultsList: $("results-list"),
    emptyState: $("empty-state"),
    emptyArt: $("empty-art"),
    emptyTitle: $("empty-title"),
    emptyDesc: $("empty-desc"),
    footerStatus: $("footer-status"),
    footerStatusText: $("footer-status-text"),
    toast: $("toast"),
  };

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------
  const state = {
    expanded: false,
    query: "",
    results: [],
    totalMatches: 0,
    selectedIndex: -1,
    searching: false,
    searchError: null,
    scanning: true,
    statusKnown: false,
    filesIndexed: 0,
    roots: [],
    rootPaths: [],
    opening: false,
    searchSeq: 0,
    searchTimer: null,
    toastTimer: null,
  };

  let morphToken = 0;
  let expandTimer = null;
  let collapseTimer = null;
  let blurTimer = null;

  // ---------------------------------------------------------------------
  // Icon library (inline SVG, trusted static markup)
  // ---------------------------------------------------------------------
  const svgOpen = (body) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

  const FILE_ICONS = {
    generic: svgOpen(
      '<path d="M7 3.5h6.6L18.5 8.4V20a.5.5 0 0 1-.5.5H7a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5Z"/><path d="M13.5 3.7V8.5h4.7"/>',
    ),
    pdf: svgOpen(
      '<path d="M7 3.5h6.6L18.5 8.4V20a.5.5 0 0 1-.5.5H7a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5Z"/><path d="M13.5 3.7V8.5h4.7"/><path d="M9.4 12.6h5.2M9.4 15.7h4"/>',
    ),
    doc: svgOpen(
      '<path d="M7 3.5h6.6L18.5 8.4V20a.5.5 0 0 1-.5.5H7a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5Z"/><path d="M13.5 3.7V8.5h4.7"/><path d="M9.4 12.4h5.2M9.4 15.6h5.2M9.4 18.7h3"/>',
    ),
    sheet: svgOpen(
      '<rect x="3.5" y="4" width="17" height="16" rx="2.6"/><path d="M3.5 9.4h17M3.5 14.6h17M9.4 9.4V20"/>',
    ),
    slides: svgOpen(
      '<rect x="3.5" y="4.3" width="17" height="11.6" rx="2.4"/><path d="M12 15.9v4.3M8.5 20.2h7"/><path d="M7.8 12.1l2.7-2.8 2.1 1.9 3.3-3.4"/>',
    ),
    image: svgOpen(
      '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="8.8" cy="9.6" r="1.5"/><path d="M4.5 17l4.2-4a1.6 1.6 0 0 1 2.2 0l2.8 2.7 1.8-1.6a1.6 1.6 0 0 1 2.1 0l2 1.9"/>',
    ),
    archive: svgOpen(
      '<rect x="4" y="4" width="16" height="5" rx="1.6"/><path d="M5.5 9v9.5A1.5 1.5 0 0 0 7 20h10a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M10 13h4"/>',
    ),
    video: svgOpen(
      '<circle cx="12" cy="12" r="8.4"/><path d="M10.2 8.7l5 3.3-5 3.3V8.7Z" fill="currentColor" stroke="none"/>',
    ),
    audio: svgOpen(
      '<path d="M9.2 17.4V6.2l9-2v10.9"/><circle cx="6.8" cy="17.4" r="2.4"/><circle cx="15.8" cy="15.1" r="2.4"/>',
    ),
    code: svgOpen(
      '<path d="M8.5 8l-4 4 4 4M15.5 8l4 4-4 4M13.5 5.5l-3 13"/>',
    ),
    design: svgOpen(
      '<path d="M12 3.5l4.4 8.1-4.4 8.9-4.4-8.9L12 3.5Z"/><circle cx="12" cy="11.4" r="1.5"/>',
    ),
    exec: svgOpen(
      '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M7.5 9.5l3 2.5-3 2.5M12.8 15h3.8"/>',
    ),
  };

  const EMPTY_ICONS = {
    prompt: svgOpen(
      '<circle cx="10.5" cy="10.5" r="6.3"/><path d="M15.3 15.3L20 20"/><path d="M18.6 3.2l.55 1.45L20.6 5.2l-1.45.55L18.6 7.2l-.55-1.45L16.6 5.2l1.45-.55z"/>',
    ),
    noResults: svgOpen(
      '<circle cx="10.5" cy="10.5" r="6.3"/><path d="M15.3 15.3L20 20"/><path d="M8.3 8.3l4.4 4.4M12.7 8.3l-4.4 4.4"/>',
    ),
    error: svgOpen(
      '<path d="M12 4.2l8.3 14.3H3.7L12 4.2Z"/><path d="M12 9.5v4.2M12 16.6h.01"/>',
    ),
  };

  const OPEN_GLYPH =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 5v5.5a3 3 0 0 1-3 3H5"/><path d="M9 9.5l-4 4 4 4"/></svg>';

  // ---------------------------------------------------------------------
  // Extension classification
  // ---------------------------------------------------------------------
  const EXTENSION_GROUPS = {
    pdf: ["pdf"],
    doc: [
      "doc",
      "docx",
      "docm",
      "odt",
      "rtf",
      "txt",
      "md",
      "markdown",
      "pages",
      "tex",
      "log",
    ],
    sheet: [
      "xls",
      "xlsx",
      "xlsm",
      "xlsb",
      "csv",
      "tsv",
      "ods",
      "numbers",
    ],
    slides: ["ppt", "pptx", "pptm", "odp", "key"],
    image: [
      "png",
      "jpg",
      "jpeg",
      "jfif",
      "gif",
      "webp",
      "bmp",
      "svg",
      "ico",
      "tif",
      "tiff",
      "heic",
      "heif",
      "avif",
      "raw",
    ],
    archive: [
      "zip",
      "rar",
      "7z",
      "tar",
      "gz",
      "tgz",
      "bz2",
      "xz",
      "iso",
      "cab",
    ],
    video: [
      "mp4",
      "mkv",
      "mov",
      "avi",
      "wmv",
      "webm",
      "m4v",
      "flv",
      "mpg",
      "mpeg",
      "3gp",
    ],
    audio: [
      "mp3",
      "wav",
      "flac",
      "aac",
      "ogg",
      "m4a",
      "wma",
      "aiff",
      "opus",
      "mid",
      "midi",
    ],
    code: [
      "js",
      "mjs",
      "cjs",
      "ts",
      "tsx",
      "jsx",
      "rs",
      "py",
      "java",
      "c",
      "cpp",
      "h",
      "hpp",
      "cs",
      "go",
      "rb",
      "php",
      "swift",
      "kt",
      "kts",
      "html",
      "htm",
      "css",
      "scss",
      "sass",
      "less",
      "json",
      "yaml",
      "yml",
      "toml",
      "xml",
      "sql",
      "sh",
      "bash",
      "ps1",
      "bat",
      "cmd",
      "vue",
      "svelte",
      "lua",
      "r",
      "dart",
      "ini",
      "cfg",
      "conf",
      "gradle",
      "ipynb",
    ],
    design: [
      "psd",
      "ai",
      "eps",
      "xd",
      "fig",
      "sketch",
      "indd",
      "afdesign",
      "afphoto",
      "blend",
      "c4d",
      "dwg",
      "stl",
      "obj",
      "fbx",
    ],
    exec: ["exe", "msi", "com", "appx", "msix", "lnk", "url"],
  };

  const EXTENSION_TO_KIND = new Map();
  for (const [kind, extensions] of Object.entries(EXTENSION_GROUPS)) {
    for (const extension of extensions) EXTENSION_TO_KIND.set(extension, kind);
  }

  function kindForExtension(ext) {
    return EXTENSION_TO_KIND.get(String(ext || "").toLowerCase()) || "generic";
  }

  // ---------------------------------------------------------------------
  // Formatting helpers
  // ---------------------------------------------------------------------
  const numberFormatter = new Intl.NumberFormat("en-US");

  function formatNumber(value) {
    return numberFormatter.format(Number(value) || 0);
  }

  function compactNumber(value) {
    const n = Number(value) || 0;
    if (n < 1000) return String(n);
    if (n < 1_000_000) {
      const v = n / 1000;
      return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}k`;
    }
    const v = n / 1_000_000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}m`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });
  }

  function truncate(value, maxLength) {
    const chars = Array.from(String(value));
    if (chars.length <= maxLength) return chars.join("");
    return `${chars.slice(0, Math.max(1, maxLength - 1)).join("")}…`;
  }

  let graphemeSegmenter = null;
  try {
    if (typeof Intl !== "undefined" && Intl.Segmenter) {
      graphemeSegmenter = new Intl.Segmenter(undefined, {
        granularity: "grapheme",
      });
    }
  } catch {
    graphemeSegmenter = null;
  }

  function splitGraphemes(text) {
    if (graphemeSegmenter) {
      const out = [];
      for (const part of graphemeSegmenter.segment(text)) out.push(part.segment);
      return out;
    }
    return Array.from(text);
  }

  /**
   * Turn a full folder path into a short, readable crumb list:
   *   C:\Users\User\Desktop\Projects\Q4  ->  Desktop › Projects › Q4
   *   C:\Users\User\OneDrive\Documents   ->  Documents
   *   D:\Games\Mods\Skyrim\Data          ->  … › Mods › Skyrim › Data
   */
  function shortenPath(parentPath) {
    if (!parentPath) return "";
    let parts = String(parentPath)
      .split(/[\\/]+/)
      .filter(Boolean);
    if (parts.length === 0) return "";

    const original = parts.slice();
    const isDrive = (part) => /^[a-zA-Z]:$/.test(part);

    // Collapse C:\Users\<name>\... to the part after the user name.
    if (parts.length >= 3 && parts[1].toLowerCase() === "users") {
      parts = parts.slice(3);
      if (parts.length > 0 && parts[0].toLowerCase() === "onedrive") {
        parts = parts.slice(1);
      }
    }

    if (parts.length === 0) return original.slice(-2).join(" › ");
    if (parts.length > 3) return `… › ${parts.slice(-3).join(" › ")}`;
    return parts.join(" › ");
  }

  function extChipLabel(ext) {
    const value = String(ext || "").toLowerCase();
    if (!value) return "FILE";
    return (value.length > 5 ? value.slice(0, 4) : value).toUpperCase();
  }

  // Render a file name with fuzzy-matched graphemes wrapped in <mark>.
  function renderHighlightedName(name, indices) {
    if (!Array.isArray(indices) || indices.length === 0) {
      return escapeHtml(name);
    }
    const graphemes = splitGraphemes(name);
    const matched = new Set(indices);
    let html = "";
    let buffer = "";
    let bufferMarked = false;

    const flush = () => {
      if (!buffer) return;
      html += bufferMarked
        ? `<mark>${escapeHtml(buffer)}</mark>`
        : escapeHtml(buffer);
      buffer = "";
    };

    for (let i = 0; i < graphemes.length; i += 1) {
      const marked = matched.has(i);
      if (buffer && marked !== bufferMarked) flush();
      bufferMarked = marked;
      buffer += graphemes[i];
    }
    flush();
    return html;
  }

  // ---------------------------------------------------------------------
  // Index status
  // ---------------------------------------------------------------------
  function applyStatus(status) {
    if (!status || typeof status !== "object") return;
    // Once the scan has finished it never restarts, so a late "scanning"
    // status (for example an in-flight get_index_status reply overtaken by
    // the final index-progress event) must not roll the UI back.
    if (state.statusKnown && !state.scanning && status.scanning) return;
    const wasScanning = state.scanning;

    state.statusKnown = true;
    state.scanning = Boolean(status.scanning);
    state.filesIndexed = Math.max(0, Number(status.filesIndexed) || 0);
    state.roots = Array.isArray(status.roots) ? status.roots : [];
    state.rootPaths = Array.isArray(status.rootPaths) ? status.rootPaths : [];

    els.app.classList.toggle("is-scanning", state.scanning);
    els.island.classList.toggle("is-scanning", state.scanning);

    // Idle pill counter
    els.idleCount.textContent =
      state.scanning && state.filesIndexed === 0
        ? "…"
        : compactNumber(state.filesIndexed);
    els.idleView.title = state.scanning
      ? `Indexing your files — ${formatNumber(state.filesIndexed)} found · Alt+Space`
      : `${formatNumber(state.filesIndexed)} files indexed · Alt+Space`;

    // Expanded header + footer
    els.rootsLabel.textContent = state.roots.length
      ? state.roots.join(" · ")
      : "No folders";
    els.rootsLabel.title = state.rootPaths.length
      ? state.rootPaths.join("\n")
      : "No scan folders were found";

    const noun = state.filesIndexed === 1 ? "file" : "files";
    if (state.scanning) {
      els.footerStatusText.textContent =
        state.filesIndexed === 0
          ? "Indexing files…"
          : `Indexing ${formatNumber(state.filesIndexed)} ${noun}…`;
    } else if (state.filesIndexed === 0) {
      els.footerStatusText.textContent = "No files indexed";
    } else {
      els.footerStatusText.textContent = `${formatNumber(state.filesIndexed)} ${noun} indexed`;
    }
    els.footerStatus.title = state.rootPaths.length
      ? state.rootPaths.join("\n")
      : "No scan folders were found";

    // Refresh prompt/no-results copy with fresh counts and scanning state.
    if (state.expanded) {
      if (!state.query.trim()) {
        const title = els.emptyTitle.textContent;
        if (title === "Find any file, instantly") updateEmptyCopy("prompt");
      } else if (state.results.length === 0 && !state.searchError) {
        updateEmptyCopy("no-results");
      }
    }

    const justFinished = wasScanning && !state.scanning;
    if (justFinished) {
      // New files may now match the active query (especially if it previously
      // had no results while indexing was still in progress).
      if (state.expanded && state.query.trim()) {
        runSearch(state.query.trim());
      }
    }
  }

  async function refreshStatus() {
    try {
      const status = await invoke("get_index_status");
      applyStatus(status);
    } catch (error) {
      console.error("Could not read index status:", error);
    }
  }

  // ---------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------
  function updateResultsHeader() {
    const query = state.query.trim();
    els.resultsLabel.classList.remove("is-active");
    if (!query) {
      els.resultsLabel.textContent = "Search your files";
      return;
    }
    if (state.searching) {
      els.resultsLabel.textContent = "Searching…";
      return;
    }
    if (state.searchError) {
      els.resultsLabel.textContent = "Search unavailable";
      return;
    }
    if (state.totalMatches === 0) {
      els.resultsLabel.textContent = "No matches";
      return;
    }
    els.resultsLabel.classList.add("is-active");
    const shown = state.results.length;
    const total = state.totalMatches;
    if (total > shown) {
      els.resultsLabel.textContent = `Top ${shown} of ${formatNumber(total)} matches`;
    } else {
      els.resultsLabel.textContent = `${formatNumber(total)} ${total === 1 ? "match" : "matches"}`;
    }
  }

  function updateEmptyCopy(mode) {
    const query = state.query.trim();
    const resolvedMode = mode || (query ? "no-results" : "prompt");
    els.emptyState.dataset.mode = resolvedMode;

    if (resolvedMode === "error") {
      els.emptyArt.innerHTML = EMPTY_ICONS.error;
      els.emptyTitle.textContent = "Search hit a snag";
      els.emptyDesc.textContent =
        "Something went wrong while searching your index. Type again to retry.";
      return;
    }

    if (resolvedMode === "no-results") {
      els.emptyArt.innerHTML = EMPTY_ICONS.noResults;
      els.emptyTitle.textContent = `No matches for “${truncate(query, 38)}”`;
      els.emptyDesc.textContent = state.scanning
        ? "Files are still being indexed in the background — try again in a moment."
        : "Try fewer letters, a different spelling, or a word from the folder path like “desktop”.";
      return;
    }

    els.emptyArt.innerHTML = EMPTY_ICONS.prompt;
    els.emptyTitle.textContent = "Find any file, instantly";
    if (state.statusKnown && !state.scanning && state.filesIndexed === 0) {
      els.emptyDesc.textContent =
        "No files were indexed. Make sure Desktop, Documents or Downloads has files, or add extra folders (see README), then restart.";
    } else if (state.scanning) {
      els.emptyDesc.textContent =
        "Start typing a file name, or add a folder name like “desktop invoice” or “q4 report” — results appear instantly.";
    } else {
      els.emptyDesc.textContent =
        "Start typing a file name, or add a folder name like “desktop invoice” or “q4 report”.";
    }
  }

  function renderResultItem(result, index) {
    const kind = kindForExtension(result.ext);
    const icon = FILE_ICONS[kind] || FILE_ICONS.generic;
    const parentText = shortenPath(result.parent) || "This folder";
    const selected = index === state.selectedIndex;
    const nameHtml = renderHighlightedName(result.name, result.matchIndices);
    return `
      <li class="result${selected ? " is-selected" : ""}" id="result-${index}" role="option" aria-selected="${selected ? "true" : "false"}" data-index="${index}" title="${escapeHtml(result.path)}">
        <span class="file-icon icon-${kind}" aria-hidden="true">${icon}</span>
        <span class="file-info">
          <span class="file-name">${nameHtml}</span>
          <span class="file-path">${escapeHtml(parentText)}</span>
        </span>
        <span class="result-end">
          <span class="ext-chip">${escapeHtml(extChipLabel(result.ext))}</span>
          <span class="open-glyph" aria-hidden="true">${OPEN_GLYPH}</span>
        </span>
      </li>`;
  }

  function renderResults({ emptyMode } = {}) {
    const query = state.query.trim();
    if (!query) {
      els.resultsList.innerHTML = "";
      els.resultsList.hidden = true;
      els.emptyState.hidden = false;
      state.selectedIndex = -1;
      updateEmptyCopy("prompt");
      updateResultsHeader();
      syncActiveDescendant();
      return;
    }

    if (state.results.length === 0) {
      els.resultsList.innerHTML = "";
      els.resultsList.hidden = true;
      els.emptyState.hidden = false;
      updateEmptyCopy(emptyMode || (state.searchError ? "error" : "no-results"));
      updateResultsHeader();
      syncActiveDescendant();
      return;
    }

    els.emptyState.hidden = true;
    els.resultsList.hidden = false;
    els.resultsList.innerHTML = state.results
      .slice(0, MAX_RESULTS)
      .map((result, index) => renderResultItem(result, index))
      .join("");
    updateResultsHeader();
    updateSelection({ scroll: false });
  }

  function syncActiveDescendant() {
    if (state.selectedIndex >= 0 && els.resultsList.children[state.selectedIndex]) {
      els.searchInput.setAttribute(
        "aria-activedescendant",
        `result-${state.selectedIndex}`,
      );
    } else {
      els.searchInput.removeAttribute("aria-activedescendant");
    }
  }

  function updateSelection({ scroll = false } = {}) {
    const items = els.resultsList.children;
    for (let i = 0; i < items.length; i += 1) {
      const selected = i === state.selectedIndex;
      items[i].classList.toggle("is-selected", selected);
      items[i].setAttribute("aria-selected", selected ? "true" : "false");
    }
    syncActiveDescendant();
    if (
      scroll &&
      state.selectedIndex >= 0 &&
      items[state.selectedIndex] &&
      typeof items[state.selectedIndex].scrollIntoView === "function"
    ) {
      items[state.selectedIndex].scrollIntoView({ block: "nearest" });
    }
  }

  function moveSelection(delta) {
    const count = state.results.length;
    if (count === 0) return;
    if (state.selectedIndex < 0) {
      state.selectedIndex = delta > 0 ? 0 : count - 1;
    } else {
      state.selectedIndex = (state.selectedIndex + delta + count) % count;
    }
    updateSelection({ scroll: true });
  }

  // ---------------------------------------------------------------------
  // Searching
  // ---------------------------------------------------------------------
  function resetSearchState() {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = null;
    state.searchSeq += 1;
    state.searching = false;
    state.searchError = null;
    state.query = "";
    state.results = [];
    state.totalMatches = 0;
    state.selectedIndex = -1;
    els.searchInput.value = "";
    els.clearButton.hidden = true;
  }

  function resetLauncherContent() {
    resetSearchState();
    els.resultsList.innerHTML = "";
    els.resultsList.hidden = true;
    els.emptyState.hidden = false;
    updateEmptyCopy("prompt");
    updateResultsHeader();
    syncActiveDescendant();
  }

  async function runSearch(query) {
    const normalized = String(query || "").trim();
    if (!normalized) {
      renderResults();
      return;
    }

    const seq = (state.searchSeq += 1);
    state.searching = true;
    state.searchError = null;
    updateResultsHeader();

    try {
      const response = await invoke("search_files", { query: normalized });
      if (seq !== state.searchSeq) return;
      if (state.query.trim() !== normalized) return;

      state.searching = false;
      state.searchError = null;
      state.results = Array.isArray(response?.results)
        ? response.results.slice(0, MAX_RESULTS)
        : [];
      state.totalMatches = Math.max(
        state.results.length,
        Number(response?.totalMatches) || 0,
      );

      if (state.results.length === 0) {
        state.selectedIndex = -1;
      } else if (state.selectedIndex < 0) {
        state.selectedIndex = 0;
      } else {
        state.selectedIndex = Math.min(
          state.selectedIndex,
          state.results.length - 1,
        );
      }
      renderResults();
    } catch (error) {
      if (seq !== state.searchSeq) return;
      console.error("search_files failed:", error);
      state.searching = false;
      state.searchError = String(error?.message || error || "Search failed");
      state.results = [];
      state.totalMatches = 0;
      state.selectedIndex = -1;
      renderResults({ emptyMode: "error" });
    }
  }

  function onSearchInput() {
    const raw = els.searchInput.value;
    state.query = raw;
    state.searchError = null;
    els.clearButton.hidden = raw.length === 0;
    window.clearTimeout(state.searchTimer);
    state.searchTimer = null;

    // Invalidate any in-flight search for the previous query immediately.
    state.searchSeq += 1;

    const trimmed = raw.trim();
    if (!trimmed) {
      state.searching = false;
      state.results = [];
      state.totalMatches = 0;
      state.selectedIndex = -1;
      renderResults();
      return;
    }

    // Start a fresh selection at the best match once results arrive.
    state.selectedIndex = 0;
    state.searching = true;
    updateResultsHeader();

    // Keep showing the previous results for a beat while the new query runs;
    // this avoids flicker on fast typists and feels more fluid.
    if (reduceMotion) {
      runSearch(trimmed);
    } else {
      state.searchTimer = window.setTimeout(() => {
        state.searchTimer = null;
        runSearch(trimmed);
      }, SEARCH_DEBOUNCE_MS);
    }
  }

  function clearSearch() {
    els.searchInput.value = "";
    onSearchInput();
    focusSearchInput();
  }

  // ---------------------------------------------------------------------
  // Collapse / expand / native window morph
  // ---------------------------------------------------------------------
  function setExpandedUi(expanded) {
    state.expanded = expanded;
    els.app.dataset.state = expanded ? "expanded" : "idle";
    els.island.classList.toggle("is-expanded", expanded);
    els.island.dataset.state = expanded ? "expanded" : "idle";
    els.idleView.inert = expanded;
    els.expandedView.inert = !expanded;
    els.expandedView.setAttribute("aria-hidden", expanded ? "false" : "true");
  }

  function focusSearchInput() {
    try {
      els.searchInput.focus({ preventScroll: true });
    } catch {
      els.searchInput.focus();
    }
    const length = els.searchInput.value.length;
    try {
      els.searchInput.setSelectionRange(length, length);
    } catch {
      /* Ignore: selection is a nicety. */
    }
  }

  function hideToast() {
    window.clearTimeout(state.toastTimer);
    state.toastTimer = null;
    els.toast.classList.remove("is-visible");
  }

  function showToast(message) {
    window.clearTimeout(state.toastTimer);
    els.toast.textContent = message;
    els.toast.classList.add("is-visible");
    state.toastTimer = window.setTimeout(() => {
      state.toastTimer = null;
      els.toast.classList.remove("is-visible");
    }, 3200);
  }

  function measureExpandedHeight(island) {
    const previousTransition = island.style.transition;
    island.style.transition = "none";
    island.style.width = `${EXPANDED_WIDTH}px`;
    island.style.height = "auto";
    const height = Math.ceil(island.getBoundingClientRect().height);
    island.style.transition = previousTransition;
    return height;
  }

  async function expandLauncher({ focus = true } = {}) {
    if (state.expanded) {
      if (focus) focusSearchInput();
      return;
    }

    window.clearTimeout(collapseTimer);
    window.clearTimeout(expandTimer);
    window.clearTimeout(blurTimer);
    blurTimer = null;
    hideToast();

    const token = (morphToken += 1);
    state.expanded = true;

    // 1. Grow the native window first, so the CSS morph is never clipped.
    try {
      await invoke("resize_window", {
        width: EXPANDED_WIDTH,
        height: EXPLICIT_HEIGHT,
      });
    } catch (error) {
      console.error("resize_window (expand) failed:", error);
    }
    if (!state.expanded || token !== morphToken) return;

    // 2. Measure the natural expanded height with transitions disabled.
    const island = els.island;
    island.style.transition = "none";
    island.style.width = `${IDLE_WIDTH}px`;
    island.style.height = `${IDLE_HEIGHT}px`;
    setExpandedUi(true);

    const expandedHeight = reduceMotion
      ? null
      : measureExpandedHeight(island);

    if (!reduceMotion) {
      // Snap back to the pill rect, force a style flush, then animate.
      island.style.transition = "none";
      island.style.width = `${IDLE_WIDTH}px`;
      island.style.height = `${IDLE_HEIGHT}px`;
      void island.offsetWidth;
      island.style.transition = "";

      requestAnimationFrame(() => {
        if (!state.expanded || token !== morphToken) return;
        island.style.width = `${EXPANDED_WIDTH}px`;
        island.style.height = `${expandedHeight}px`;
      });

      expandTimer = window.setTimeout(() => {
        expandTimer = null;
        if (!state.expanded || token !== morphToken) return;
        // Hand sizing back to CSS (.is-expanded => width 620px; height auto)
        // so content changes can grow/shrink the panel freely.
        island.style.width = "";
        island.style.height = "";
      }, MORPH_MS);
    } else {
      island.style.width = "";
      island.style.height = "";
      island.style.transition = "";
    }

    if (focus) {
      try {
        await invoke("focus_window");
      } catch (error) {
        console.error("focus_window failed:", error);
      }
      if (!state.expanded || token !== morphToken) return;
      focusSearchInput();
    }
  }

  function collapseLauncher() {
    if (!state.expanded) return;

    window.clearTimeout(expandTimer);
    window.clearTimeout(collapseTimer);
    window.clearTimeout(blurTimer);
    blurTimer = null;
    hideToast();

    const token = (morphToken += 1);
    state.expanded = false;

    const island = els.island;
    // Freeze the panel at its current rendered size while switching classes.
    const rect = island.getBoundingClientRect();
    island.style.transition = "none";
    island.style.width = `${rect.width}px`;
    island.style.height = `${rect.height}px`;
    void island.offsetWidth;

    setExpandedUi(false);
    island.style.transition = "";
    void island.offsetWidth;

    if (reduceMotion) {
      finishCollapse(token);
      return;
    }

    requestAnimationFrame(() => {
      if (state.expanded || token !== morphToken) return;
      island.style.width = `${IDLE_WIDTH}px`;
      island.style.height = `${IDLE_HEIGHT}px`;
    });

    collapseTimer = window.setTimeout(() => {
      collapseTimer = null;
      finishCollapse(token);
    }, MORPH_MS);
  }

  async function finishCollapse(token) {
    if (state.expanded || token !== morphToken) return;

    const island = els.island;
    island.style.width = `${IDLE_WIDTH}px`;
    island.style.height = `${IDLE_HEIGHT}px`;

    // Shrink the native window only after the panel has morphed back to a pill.
    try {
      await invoke("resize_window", {
        width: IDLE_WIDTH,
        height: IDLE_HEIGHT,
      });
    } catch (error) {
      console.error("resize_window (collapse) failed:", error);
    }
    if (state.expanded || token !== morphToken) return;

    island.style.width = "";
    island.style.height = "";
    island.style.transition = "";
    resetLauncherContent();
  }

  function toggleLauncher() {
    if (state.expanded) collapseLauncher();
    else expandLauncher();
  }

  // ---------------------------------------------------------------------
  // Opening files
  // ---------------------------------------------------------------------
  async function openResult(index) {
    const item = state.results[index];
    if (!item || state.opening) return;
    state.opening = true;
    try {
      await invoke("open_file", { path: item.path });
      state.opening = false;
      collapseLauncher();
    } catch (error) {
      state.opening = false;
      console.error("open_file failed:", error);
      const message =
        typeof error === "string"
          ? error
          : String(error?.message || "Could not open that file.");
      showToast(truncate(message.replace(/^Error:\s*/i, ""), 96));
    }
  }

  // ---------------------------------------------------------------------
  // Keyboard + pointer interactions
  // ---------------------------------------------------------------------
  function onGlobalKeyDown(event) {
    if (event.key === "Escape") {
      if (event.isComposing) return;
      if (state.expanded) {
        event.preventDefault();
        collapseLauncher();
      }
      return;
    }

    if (!state.expanded) {
      // The idle pill is a native <button>; Enter/Space already trigger click.
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return;
    }

    if (event.key === "Enter") {
      if (event.isComposing || event.keyCode === 229) return;
      // Let a focused clear button activate normally.
      if (document.activeElement === els.clearButton) return;
      event.preventDefault();
      if (state.results.length > 0 && state.selectedIndex >= 0) {
        openResult(state.selectedIndex);
      }
      return;
    }

    if (event.key === "Tab") {
      // Keep focus inside the launcher while expanded.
      event.preventDefault();
      focusSearchInput();
      return;
    }

    if (
      document.activeElement !== els.searchInput &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      // If focus landed on the panel background, route typing to the input.
      focusSearchInput();
    }
  }

  function bindEvents() {
    els.idleView.addEventListener("click", () => {
      expandLauncher();
    });

    els.searchInput.addEventListener("input", onSearchInput);
    els.clearButton.addEventListener("click", clearSearch);

    // Keep focus on the search input while clicking around the panel.
    els.island.addEventListener("mousedown", (event) => {
      if (!state.expanded) return;
      if (event.target === els.searchInput) return;
      event.preventDefault();
    });

    // Clicking the transparent dead-zone of the expanded native window
    // (outside the visible panel) collapses the island.
    window.addEventListener(
      "pointerdown",
      (event) => {
        if (!state.expanded) return;
        if (els.island.contains(event.target)) return;
        collapseLauncher();
      },
      true,
    );

    // Mouse hover updates the highlighted result.
    els.resultsList.addEventListener("pointermove", (event) => {
      const item = event.target.closest?.(".result");
      if (!item) return;
      const index = Number.parseInt(item.dataset.index ?? "", 10);
      if (
        Number.isInteger(index) &&
        index >= 0 &&
        index < state.results.length &&
        index !== state.selectedIndex
      ) {
        state.selectedIndex = index;
        updateSelection({ scroll: false });
      }
    });

    els.resultsList.addEventListener("click", (event) => {
      const item = event.target.closest?.(".result");
      if (!item) return;
      const index = Number.parseInt(item.dataset.index ?? "", 10);
      if (Number.isInteger(index) && state.results[index]) {
        openResult(index);
      }
    });

    window.addEventListener("keydown", onGlobalKeyDown);
  }

  async function bindTauriEvents() {
    if (typeof listen !== "function") {
      console.error("Tauri event API is unavailable.");
      return;
    }
    try {
      await listen("toggle-search", () => toggleLauncher());
      await listen("window-blur", () => {
        if (!state.expanded) return;
        // Focus can flicker briefly while the native window is being resized
        // or re-anchored; only collapse when focus is really gone.
        window.clearTimeout(blurTimer);
        blurTimer = window.setTimeout(() => {
          blurTimer = null;
          if (state.expanded && !document.hasFocus()) collapseLauncher();
        }, 160);
      });
      await listen("index-progress", (event) => {
        applyStatus(event?.payload);
      });
    } catch (error) {
      console.error("Could not subscribe to Tauri events:", error);
    }
  }

  // ---------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------
  async function init() {
    bindEvents();

    if (typeof invoke !== "function") {
      els.emptyTitle.textContent = "Tauri bridge unavailable";
      els.emptyDesc.textContent =
        "Run the app through Tauri (cargo tauri dev or npm run dev) rather than opening src/index.html directly.";
      updateEmptyCopy("error");
      return;
    }

    // Subscribe before asking for the initial status: a scan-completion event
    // fired while the status request is in flight is then never missed.
    await bindTauriEvents();
    await refreshStatus();
    updateEmptyCopy("prompt");
  }

  init().catch((error) => {
    console.error("Instant File Search failed to initialize:", error);
  });
})();

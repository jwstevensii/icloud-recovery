"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { isSearchRules, normalizeQuery, pageSizes, sorts, type Action, type CatalogStatus, type CatalogView, type DeletedRange, type Job, type SearchRule, type SelectionRequest, type Sort, type View } from "@/recovery";

type Selection = { revision: string; all: boolean; ids: Set<string> };
type Review = { action: "restore" | "delete"; revision: string; count: number; fileName?: string; selection: SelectionRequest };

const number = new Intl.NumberFormat("en-US");
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const syncDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const emptyIds = new Set<string>();

const historyLimit = 10;
const historyKey = "icloud-recovery.search-history.";

const emptyRule: SearchRule = { query: "", regex: false, exclude: false, enabled: true };
type SearchRow = SearchRule & { id: number };

type TableHeight = "auto" | "expanded" | number;

type TabSearch = {
  tableHeight?: TableHeight;
  filtersCollapsed?: boolean;
  rows: SearchRow[];
  fromDay: string;
  throughDay: string;
  draftTypes: string[];
  appliedQuery: string;
  fileTypes: string[];
  deletedRange: DeletedRange;
  sort: Sort;
};

const defaultSearch: TabSearch = {
  rows: [{ ...emptyRule, id: 0 }], fromDay: "", throughDay: "", draftTypes: [],
  appliedQuery: JSON.stringify([emptyRule]), fileTypes: [], deletedRange: {}, sort: "newest",
};

const catalogTabs: View[] = ["recoverable", "current", "restored", "deleted"];
const tabSearchKey = "icloud-recovery.tab-search.v1.";

const unsavedSearches = new Map<View, string | null>();
const searchChanged = "icloud-recovery-search-changed";

function subscribeToSearch(listener: () => void) {
  window.addEventListener("storage", listener);
  window.addEventListener(searchChanged, listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener(searchChanged, listener);
  };
}

function storedTabSearch(view: View) {
  if (unsavedSearches.has(view)) return unsavedSearches.get(view);
  try {
    return localStorage.getItem(tabSearchKey + view);
  } catch {
    return null;
  }
}

function storeTabSearch(view: View, search: TabSearch | null) {
  const value = search && JSON.stringify(search);
  try {
    if (value === null) localStorage.removeItem(tabSearchKey + view);
    else localStorage.setItem(tabSearchKey + view, value);
    unsavedSearches.delete(view);
  } catch {
    unsavedSearches.set(view, value);
  }
  window.dispatchEvent(new Event(searchChanged));
}

function readTabSearch(stored: string | null | undefined): TabSearch | undefined {
  try {
    if (!stored) return;
    const value = JSON.parse(stored);
    if (!value || !isSearchRules(value.rows) || !value.rows.length ||
        typeof value.appliedQuery !== "string" || !isSearchRules(JSON.parse(value.appliedQuery)) ||
        !sorts.includes(value.sort)) return;
    const validDay = (day: unknown) => typeof day === "string" &&
      (day === "" || (/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))));
    const validTypes = (types: unknown) => Array.isArray(types) && types.every(type => typeof type === "string");
    if (!validDay(value.fromDay) || !validDay(value.throughDay) || !validTypes(value.draftTypes) ||
        !validTypes(value.fileTypes) || !value.deletedRange || typeof value.deletedRange !== "object") return;
    for (const bound of [value.deletedRange.deletedFrom, value.deletedRange.deletedBefore]) {
      if (bound !== undefined && (typeof bound !== "string" || new Date(bound).toISOString() !== bound)) return;
    }
    const ids = value.rows.map((row: SearchRow) => row.id);
    if (!ids.every((id: number) => Number.isSafeInteger(id) && id >= 0) || new Set(ids).size !== ids.length) return;
    if (value.tableHeight === "viewport") value.tableHeight = "auto";
    return value;
  } catch {
    return undefined;
  }
}

type RecentSearch = Pick<SearchRule, "query" | "regex" | "exclude">;

function recentEntries(values: unknown[]): RecentSearch[] {
  const entries = new Map<string, RecentSearch>();
  for (const value of values) {
    const rule = typeof value === "string" ? { query: value, regex: false, exclude: false } : value;
    if (!rule || typeof rule !== "object" || !("query" in rule) || typeof rule.query !== "string" ||
        !rule.query.length || rule.query.length > 200 || !("regex" in rule) || typeof rule.regex !== "boolean" ||
        !("exclude" in rule) || typeof rule.exclude !== "boolean") continue;
    const entry = { query: rule.query, regex: rule.regex, exclude: rule.exclude };
    entries.set(JSON.stringify(entry), entry);
    if (entries.size === historyLimit) break;
  }
  return [...entries.values()];
}

function readSearchHistory(view: View, fallback: RecentSearch[]) {
  try {
    for (const key of [`entries.${view}`, "entries", "values"]) {
      const stored = localStorage.getItem(historyKey + key);
      if (stored !== null) {
        const values: unknown = JSON.parse(stored);
        return Array.isArray(values) ? recentEntries(values) : fallback;
      }
    }
    const combined = localStorage.getItem(historyKey + "combined");
    if (combined !== null) {
      const entries: unknown = JSON.parse(combined);
      return Array.isArray(entries) ? recentEntries(entries.filter(isSearchRules)
        .flatMap(rules => rules.filter(rule => rule.enabled !== false))) : fallback;
    }
    const legacy: unknown[] = [];
    for (const mode of ["text", "regex", "exclude"]) {
      const entries: unknown = JSON.parse(localStorage.getItem(historyKey + mode) ?? "[]");
      if (Array.isArray(entries)) {
        for (const query of entries) legacy.push({ query, regex: mode !== "text", exclude: mode === "exclude" });
      }
    }
    return legacy.length ? recentEntries(legacy) : fallback;
  } catch {
    return fallback;
  }
}

function localDayBoundary(day: string, nextDay = false) {
  if (!day) return undefined;
  const date = new Date(day + "T00:00:00");
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

function formatSize(bytes: number | null) {
  if (bytes === null) return "—";
  if (bytes < 1_024) return `${number.format(bytes)} B`;
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1_024)), 4);
  return `${(bytes / 1_024 ** power).toFixed(1)} ${["B", "KB", "MB", "GB", "TB"][power]}`;
}

function remainingTime(job: Job) {
  if (job.pauseRequested || job.stopRequested || job.retryAt) return "";
  const eta = job.eta;
  if (!eta) return " · Estimating…";
  if (eta.seconds === null) {
    return eta.phase === "index" && !eta.totalKnown ? " · Remaining item count unknown" : " · Estimating…";
  }
  const hours = Math.floor(eta.seconds / 3600);
  const minutes = Math.floor((eta.seconds % 3600) / 60);
  const seconds = eta.seconds % 60;
  const duration = [hours ? `${hours}h` : "", hours || minutes ? `${minutes}m` : "", `${seconds}s`]
    .filter(Boolean).join(" ");
  const scope = { drive: "for known folders", index: "for indexing (estimated item count)",
    folders: "for folder lookup", restore: "to process files" }[eta.phase];
  if (eta.waiting) return ` · Last estimate: ${duration} remaining ${scope} at the previous batch`;
  return ` · Est. ${duration} remaining ${scope}`;
}

function jobProgress(job: Job) {
  if (job.stopRequested) return { title: "Stopping sync", detail: "Waiting for the current batch to finish." };
  if (job.folderProgress) {
    const { checked, total } = job.folderProgress;
    return { title: job.message || "Looking up folders",
      detail: `${number.format(checked)} of ${number.format(total)} folders checked${remainingTime(job)}` };
  }
  const syncRate = job.syncedPerMinute === undefined || job.eta?.phase === "folders"
    ? "" : ` · ${number.format(Math.round(job.syncedPerMinute))} files/min`;
  if (job.action === "syncCurrent") {
    return { title: job.pauseRequested ? "Pausing after the current folder batch" : "Reading iCloud Drive", detail: `${number.format(job.processed)} files found in ${number.format(job.pages)} folders${syncRate}${remainingTime(job)}` };
  }
  if (job.action === "sync") {
    const items = `${number.format(job.processed)} items indexed`;
    return { title: job.message || "Syncing from iCloud", detail: `${items} · ${number.format(job.pages)} pages saved${syncRate}${remainingTime(job)}` };
  }
  if (job.action === "resolveRestoredFolders") {
    return { title: "Looking up restored folders", detail: `Checking missing paths in the restored catalog${remainingTime(job)}` };
  }
  if (job.action === "refresh") {
    return { title: "Refreshing selected items and folders", detail: `${number.format(job.processed)} of ${number.format(job.total)} updated · ${number.format(job.pages)} recovery pages checked` };
  }
  if (job.action === "delete") {
    return { title: "Permanently deleting selected files", detail: `${number.format(job.confirmed)} of ${number.format(job.total)} deleted` };
  }
  if (job.action === "restore") {
    const rate = job.restoredPerMinute === undefined ? "" : ` · ${number.format(Math.round(job.restoredPerMinute))} files/min`;
    return {
      title: job.message || "Restoring to iCloud Drive",
      detail: `${number.format(job.processed)} of ${number.format(job.total)} processed · ${number.format(job.confirmed)} restored${rate}${remainingTime(job)}`,
    };
  }
  return { title: "Opening Apple sign-in", detail: "Look for the Chrome window." };
}

function JobProgressBar({ job }: { job: Job }) {
  if (job.folderProgress) {
    const { checked, total } = job.folderProgress;
    return <progress aria-label="Folder lookup progress" value={total ? checked : undefined} max={total || 1} />;
  }
  if (job.action === "restore" || job.action === "delete") {
    return <progress aria-label="Selection progress" value={job.processed} max={job.total} />;
  }
  return <span className="spinner" aria-hidden="true" />;
}

const refreshIconPath = "M20 7v5h-5 M20 12a8 8 0 1 0-2.34 5.66";
const selectionActions = [
  { action: "refresh", label: "Refresh", path: refreshIconPath },
  { action: "restore", label: "Restore", path: "m8 4-5 5 5 5 M3 9h11a6 6 0 0 1 0 12" },
  { action: "delete", label: "Permanently delete", path: "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7" },
] as const;

function ActionIcon({ path }: { path: string }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d={path} />
  </svg>;
}

function ResizableHeader({ label, minWidth, className, title, children, direction, onSort }: {
  label: string; minWidth: number; className?: string; title?: string; children?: ReactNode; direction?: "ascending" | "descending"; onSort?: () => void;
}) {
  const header = useRef<HTMLTableCellElement>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);

  function prepareResize() {
    const cell = header.current!;
    const table = cell.closest("table")!;
    // Freeze the current layout so other columns stay put during the drag.
    const headers = Array.from(table.tHead!.rows[0].cells);
    const widths = headers.map((th) => th.getBoundingClientRect().width);
    headers.forEach((th, index) => {
      if (widths[index]) th.style.width = widths[index] + "px";
    });
    table.style.width = "1px"; // Fixed layout expands the table to the sum of the column widths.
    return widths[cell.cellIndex];
  }

  function resize(width: number) {
    header.current!.style.width = Math.max(minWidth, Math.round(width)) + "px";
  }

  return <th ref={header} scope="col" className={className} title={title} aria-sort={direction}>
    {onSort ? <button type="button" className="column-sort" onClick={onSort}>
      {label} <span aria-hidden="true">{direction === "ascending" ? "↑" : direction === "descending" ? "↓" : "↕"}</span>
    </button> : children ?? label}
    <button type="button" className="column-resizer" aria-label={`Resize ${label} column`}
      title={`Resize ${label} column. Drag or use the left and right arrow keys.`}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, x: event.clientX, width: prepareResize() };
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointerId === event.pointerId)
          resize(drag.current.width + event.clientX - drag.current.x);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        resize(prepareResize() + (event.key === "ArrowLeft" ? -16 : 16));
      }} />
  </th>;
}

export default function Home() {
  const [view, setView] = useState<View>("recoverable");
  const stored = useSyncExternalStore(subscribeToSearch, () => storedTabSearch(view), () => undefined);
  const search = useMemo(() => readTabSearch(stored) ?? defaultSearch, [stored]);
  const { rows, fromDay, throughDay, draftTypes, appliedQuery, fileTypes, deletedRange, sort } = search;

  function updateSearch(changes: Partial<TabSearch>) {
    storeTabSearch(view, { ...search, ...changes });
  }

  const recent = useRef<Partial<Record<View, RecentSearch[]>>>({});
  const [suggestionsByTab, setSuggestionsByTab] = useState<Partial<Record<View, RecentSearch[]>>>({});
  const saveRecentSearches = useCallback((view: View, entries: RecentSearch[]) => {
    recent.current[view] = entries;
    setSuggestionsByTab(previous => ({ ...previous, [view]: entries }));
    try {
      localStorage.setItem(historyKey + "entries." + view, JSON.stringify(entries));
    } catch {
      // The in-memory list still works for this session.
    }
  }, []);
  const suggestions = suggestionsByTab[view] ?? [];
  const reversedDates = Boolean(fromDay && throughDay && throughDay < fromDay);
  const [invalid, setInvalid] = useState<{ key: string; message: string } | null>(null);
  const [folder, setFolder] = useState<string[] | null>(null);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState<number>(pageSizes[0]);
  const [jump, setJump] = useState<string | null>(null);
  const [latest, setLatest] = useState<{ key: string; data: CatalogView } | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<Action | "clear" | "pause" | "resumeDrive" | "stop" | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const headerCheckbox = useRef<HTMLInputElement>(null);
  const typeDropdown = useRef<HTMLDetailsElement>(null);
  const typesBeforeEdit = useRef<string[] | null>(null);
  const reviewDialog = useRef<HTMLDialogElement>(null);
  const historyRequest = useRef<{ view: View; query: string; entries: RecentSearch[] } | null>(null);
  const awaitingPost = useRef(false);
  const params = new URLSearchParams({ rules: appliedQuery, view, sort, page: String(page), size: String(size) });
  if (folder) {
    params.set("layout", "folders");
    for (const part of folder) params.append("folder", part);
  }
  if (deletedRange.deletedFrom) params.set("deletedFrom", deletedRange.deletedFrom);
  if (deletedRange.deletedBefore) params.set("deletedBefore", deletedRange.deletedBefore);
  for (const type of fileTypes) params.append("type", type);
  const key = params.toString();
  const storageReady = stored !== undefined;

  useEffect(() => {
    function closeOnOutsideClick(event: MouseEvent) {
      const dropdown = typeDropdown.current;
      if (dropdown?.open && !event.composedPath().includes(dropdown)) dropdown.open = false;
    }
    document.addEventListener("click", closeOnOutsideClick, true);
    return () => document.removeEventListener("click", closeOnOutsideClick, true);
  }, []);

  useEffect(() => {
    if (!storageReady) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let previous: CatalogView | undefined;
    let failures = 0;
    async function load() {
      const pendingHistory = historyRequest.current;
      const requested = pendingHistory?.view === view && pendingHistory.query === appliedQuery ? pendingHistory : null;
      try {
        const since = previous ? `&since=${encodeURIComponent(previous.catalogVersion)}` : "";
        const response = await fetch(`/api/recovery?${key}${since}`, { cache: "no-store", signal: controller.signal });
        if (response.status === 400) {
          const { error } = await response.json();
          if (!controller.signal.aborted) {
            if (historyRequest.current === requested) historyRequest.current = null;
            setInvalid({ key, message: error });
            setLoadError("");
            if (!awaitingPost.current) setPending(null);
          }
          return;
        }
        if (!response.ok) throw new Error("The local catalog is unavailable. Try refreshing.");
        const payload: CatalogView | CatalogStatus = await response.json();
        if (!("files" in payload) && !previous) throw new Error("Missing catalog results");
        const data = "files" in payload ? payload : { ...previous!, ...payload };
        previous = data;
        if (controller.signal.aborted) return;
        setInvalid(null);
        setLatest({ key, data });
        if (requested && historyRequest.current === requested) {
          historyRequest.current = null;
          const previous = readSearchHistory(view, recent.current[view] ?? []);
          saveRecentSearches(view, recentEntries([...requested.entries, ...previous]));
        }
        setLoadError("");
        if (!awaitingPost.current) setPending(null);
        failures = 0;
        if (data.job?.state === "running" || data.fileJob?.state === "running" || data.refreshJob?.state === "running" || data.connection === "waiting") {
          timer = setTimeout(load, 800);
        }
      } catch {
        if (controller.signal.aborted) return;
        setLoadError("The local catalog is unavailable. Try refreshing.");
        if (!awaitingPost.current) setPending(null);
        if (++failures <= 2) timer = setTimeout(load, failures * 4_000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [appliedQuery, key, refresh, storageReady, view, saveRecentSearches]);

  const data = latest?.data;
  const patternError = invalid?.key === key ? invalid.message : "";
  const results = !patternError && latest?.key === key ? data : undefined;
  const hasPattern = (JSON.parse(appliedQuery) as SearchRule[]).some(rule => rule.enabled !== false && rule.query);

  const job = data?.job;
  const activeJob = job?.state === "running" ? job : null;
  const fileJob = data?.fileJob;
  const fileActionRunning = fileJob?.state === "running";
  const refreshJob = data?.refreshJob;
  const refreshRunning = refreshJob?.state === "running";
  const busy = Boolean(refreshRunning || pending || activeJob || fileActionRunning || job?.resumeInPlace);
  const connected = data?.connection === "connected";
  const watchingLogin = data?.connection === "waiting";
  const syncAction = data?.checkpoint ? "Resume sync" : data?.syncedAt ? "Sync again" : "Sync files";
  const recoveryScanning = data?.canActDuringSync && activeJob?.action === "sync";
  const selectableForAction = view === "recoverable" && Boolean(results?.revision) && !pending && !refreshRunning && !fileActionRunning &&
    (!activeJob || data?.canActDuringSync === true);
  const canRefresh = !pending && !refreshRunning && (!busy || data?.canRefreshDuringRestore === true);
  const supportsSelection = view === "recoverable" || view === "restored";
  const selectable = selectableForAction || (supportsSelection && Boolean(results?.revision) && canRefresh);
  const canActOnSelection = Boolean(selectableForAction && connected && !job?.resumeInPlace &&
    (recoveryScanning || (data?.syncedAt && !data.checkpoint)));
  const validSelection = selection?.revision === data?.revision ? selection : null;
  const selectedIds = validSelection?.ids ?? emptyIds;
  const selectAll = validSelection?.all ?? false;
  const selectedCount = selectAll ? Math.max(0, (data?.total ?? 0) - selectedIds.size) : selectedIds.size;
  const visible = results?.files ?? [];
  const checkedRows = visible.filter((file) => selectAll !== selectedIds.has(file.id)).length;
  const pageChecked = visible.length > 0 && checkedRows === visible.length;
  const someChecked = checkedRows > 0 && !pageChecked;

  useEffect(() => {
    if (headerCheckbox.current) headerCheckbox.current.indeterminate = someChecked;
  }, [someChecked, results]);

  function setChecked(ids: string[], checked: boolean) {
    const revision = results?.revision;
    if (!revision) return;
    setSelection((previous) => {
      const current = previous?.revision === revision ? previous : null;
      const next = new Set(current?.ids);
      const all = current?.all ?? false;
      for (const id of ids) {
        if (checked !== all) next.add(id);
        else next.delete(id);
      }
      return { revision, all, ids: next };
    });
  }

  function changePage(next: number) {
    setPage(next);
    setJump(null);
  }

  function browseFolder(next: string[] | null) {
    setFolder(next);
    setSelection(null);
    changePage(1);
  }

  function applyOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat) return;
    event.preventDefault();
    applyFilters(rows, true);
  }

  function applyFilters(nextRows: SearchRow[], saveHistory: boolean) {
    if (reversedDates) {
      updateSearch({ rows: nextRows });
      return;
    }
    const rules = nextRows.map(({ query, regex, exclude, enabled = true }) => ({
      query: normalizeQuery(query, regex ? "regex" : "text"), regex, exclude, enabled,
    }));
    const query = JSON.stringify(rules);
    const entries = rules.filter(rule => rule.enabled && rule.query);
    historyRequest.current = saveHistory && entries.length ? { view, query, entries } : null;
    updateSearch({
      deletedRange: { deletedFrom: localDayBoundary(fromDay), deletedBefore: localDayBoundary(throughDay, true) },
      rows: nextRows, appliedQuery: query, fileTypes: draftTypes,
    });
    browseFolder(folder === null ? null : []);
    setRefresh(value => value + 1);
  }

  function updateRow(id: number, update: Partial<SearchRule>) {
    const nextRows = rows.map(row => row.id === id ? { ...row, ...update } : row);
    if (update.enabled !== undefined) applyFilters(nextRows, false);
    else updateSearch({ rows: nextRows });
  }

  function editFileTypes(types: string[]) {
    typesBeforeEdit.current ??= draftTypes;
    updateSearch({ draftTypes: types });
  }

  function applyFileTypesOnClose() {
    const before = typesBeforeEdit.current;
    typesBeforeEdit.current = null;
    if (!before) return;
    const matchesDraft = (types: string[]) => types.length === draftTypes.length && types.every(type => draftTypes.includes(type));
    if (matchesDraft(before) || matchesDraft(fileTypes)) return;
    updateSearch({ fileTypes: draftTypes });
    browseFolder(folder === null ? null : []);
  }

  function changeView(next: View) {
    applyFileTypesOnClose();
    historyRequest.current = null;
    setFolder(current => current === null ? null : []);
    setView(next);
    setSelection(null);
    changePage(1);
  }

  async function submit(action: Action | "clear" | "pause" | "resumeDrive" | "stop", options: Record<string, unknown> = {}) {
    if (awaitingPost.current) return;
    awaitingPost.current = true;
    setActionError("");
    setPending(action);
    try {
      const response = await fetch("/api/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...options }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not start the operation.");
      if (action !== "connect" && action !== "stop") setSelection(null);
      if (action === "clear") {
        typesBeforeEdit.current = null;
        for (const tab of catalogTabs) storeTabSearch(tab, null);
        changeView("recoverable");
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not start the operation.");
      setPending(null);
    } finally {
      awaitingPost.current = false;
      setRefresh((value) => value + 1);
    }
  }

  function chooseSelectionAction(action: Review["action"] | "refresh") {
    if (!connected || !selectable || !results?.revision || !selectedCount || !validSelection) return;
    const selection: SelectionRequest = selectAll
      ? { query: "", rules: JSON.parse(appliedQuery), fileTypes, ...deletedRange, exclude: [...selectedIds], count: selectedCount }
      : { ids: [...selectedIds] };
    runFileAction(action, selection, selectedCount);
  }

  function runFileAction(action: Review["action"] | "refresh", selection: SelectionRequest, count: number, fileName?: string) {
    if (!connected || !selectable || !results?.revision) return;
    if (action === "refresh") {
      if (!canRefresh) return;
      if (view === "restored") void submit("resolveRestoredFolders", { background: true, selection, revision: results.revision });
      else void submit(action, { selection, revision: results.revision });
      return;
    }
    if (!canActOnSelection) return;
    setReview({ action, revision: results.revision, count, fileName, selection });
    reviewDialog.current?.showModal();
  }

  function confirmSelection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!review || review.revision !== data?.revision || !canActOnSelection) return;
    reviewDialog.current?.close();
    void submit(review.action, { selection: review.selection, revision: review.revision });
  }

  const fileProgress = fileJob?.state === "running" ? jobProgress(fileJob) : null;
  const progress = activeJob ? jobProgress(activeJob) : null;
  const connectionText = data?.demo ? "Demo mode" : connected ? "iCloud connected" : watchingLogin ? "Waiting for sign-in" : "iCloud disconnected";
  const lastSync = view === "current" ? data?.currentSyncedAt : data?.syncedAt;
  const currentPage = results?.page ?? page;
  const folders = results?.folderListing?.folders ?? [];
  const rowsOnPage = visible.length + folders.length;
  const heightPreference = search.tableHeight ?? "auto";
  const tableHeight = typeof heightPreference === "number" && heightPreference >= rowsOnPage
    ? "expanded" : heightPreference;
  const fileList = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const list = fileList.current;
    const table = list?.querySelector("table");
    if (!list || !table || typeof tableHeight !== "number") return;
    const rows = Array.from(table.tBodies[0].rows).slice(0, tableHeight);
    const last = rows.at(-1);
    if (!last) return;
    function measure() {
      if (!list || !table || !last) return;
      const height = last.getBoundingClientRect().bottom - table.getBoundingClientRect().top;
      // Include the border and any horizontal scrollbar below the visible rows.
      list.style.setProperty("--visible-rows-height", Math.ceil(height + list.offsetHeight - list.clientHeight) + "px");
    }
    measure();
    const observer = new ResizeObserver(measure);
    if (table.tHead) observer.observe(table.tHead);
    observer.observe(table);
    for (const row of rows) observer.observe(row);
    // Keep the measured height while polling replaces the observed rows.
    return () => observer.disconnect();
  }, [tableHeight, results]);
  const entryCount = results?.folderListing?.entries ?? results?.total ?? 0;
  const columnCount = (view === "current" ? 5 : view === "deleted" ? 6 : view === "restored" ? 8 : 7) - (folder ? 1 : 0);
  const resultSummary = entryCount ? `${number.format((currentPage - 1) * size + 1)}–${number.format((currentPage - 1) * size + visible.length + folders.length)} of ${number.format(entryCount)}` : "0 results";
  const needsSetup = !data?.syncedAt && !data?.checkpoint;
  const message = actionError || (job?.state === "error" ? job.message : "");

  function changeSort(next: Sort) {
    updateSearch({ sort: next });
    changePage(1);
  }

  function sortHeader(ascending: Sort, descending: Sort, first: Sort = ascending) {
    const direction = sort === ascending ? "ascending" as const : sort === descending ? "descending" as const : undefined;
    return { direction, onSort: () => changeSort(sort === ascending ? descending : sort === descending ? ascending : first) };
  }

  function renderPagination(position: "top" | "bottom") {
    const layoutControls = (
      <>
        <div className="layout-switch" role="group" aria-label="File layout">
          <button type="button" aria-pressed={folder === null} onClick={() => browseFolder(null)}>Files</button>
          <button type="button" aria-pressed={folder !== null} onClick={() => browseFolder([])}>Folders</button>
        </div>
        <label className="sort-control"><span>Sort by</span><select value={sort} onChange={event => changeSort(event.target.value as Sort)}>
          <option value="newest">{view === "current" ? "Newest modified" : view === "restored" ? "Newest restored" : "Newest deleted"}</option>
          <option value="oldest">{view === "current" ? "Oldest modified" : view === "restored" ? "Oldest restored" : "Oldest deleted"}</option>
          <option value="name">Filename A–Z</option>
          <option value="nameDesc">Filename Z–A</option>
          <option value="type">Type A–Z</option>
          <option value="typeDesc">Type Z–A</option>
          <option value="path">Path A–Z</option>
          <option value="pathDesc">Path Z–A</option>
          {(view === "restored" || view === "deleted") && <>
            <option value="confirmed">Confirmed first</option>
            <option value="unconfirmed">Unconfirmed first</option>
          </>}
          <option value="smallest">Smallest size</option>
          <option value="size">Largest size</option>
        </select></label>
        <label className="rows-control">Rows <select value={size} onChange={(event) => { setSize(Number(event.target.value)); changePage(1); }}>
          {pageSizes.map((value) => <option key={value}>{value}</option>)}
        </select></label>
        <label className="rows-control row-visibility-control">Row visibility
          <select value={tableHeight} onChange={event => {
            const value = event.target.value;
            updateSearch({ tableHeight: value === "auto" || value === "expanded" ? value : Number(value) });
          }}>
            <option value="auto">Automatic</option>
            {Array.from({ length: Math.max(0, Math.floor((rowsOnPage - 1) / 5)) }, (_, i) => (i + 1) * 5)
              .map(count => <option key={count} value={count}>{count} rows</option>)}
            <option value="expanded">Show all rows</option>
          </select>
        </label>
      </>
    );
    const pageControls = (
      <>
        <nav className="pagination" aria-label={`Catalog pages (${position})`}>
          <button className="button page-button" aria-label="First page" disabled={!results || currentPage === 1} onClick={() => changePage(1)}><ActionIcon path="M6 5v14 M17 6l-6 6 6 6" /></button>
          <button className="button page-button" aria-label="Previous page" disabled={!results || currentPage === 1} onClick={() => changePage(currentPage - 1)}><ActionIcon path="m15 6-6 6 6 6" /></button>
          <form onSubmit={(event) => {
            event.preventDefault();
            if (results && Number.isSafeInteger(Number(jump)) && Number(jump) > 0) changePage(Math.min(Number(jump), results.pages));
          }}>
            <input aria-label="Page number" title="Enter a page number and press Enter" inputMode="numeric" pattern="[0-9]+" maxLength={10} value={jump ?? currentPage} onChange={(event) => setJump(event.target.value)} disabled={!results || results.pages <= 1} onBlur={() => setJump(null)} />
            <span>of {number.format(results?.pages ?? 1)}</span>
          </form>
          <button className="button page-button" aria-label="Next page" disabled={!results || currentPage >= results.pages} onClick={() => changePage(currentPage + 1)}><ActionIcon path="m9 6 6 6-6 6" /></button>
          <button className="button page-button" aria-label="Last page" disabled={!results || currentPage >= results.pages} onClick={() => changePage(results?.pages ?? 1)}><ActionIcon path="M18 5v14 M7 6l6 6-6 6" /></button>
        </nav>
        <span aria-live={position === "bottom" ? "polite" : undefined}>{results ? resultSummary : patternError ? "Invalid pattern" : "Loading results…"}</span>
      </>
    );
    return <div className="table-footer">{position === "top" && layoutControls}{pageControls}</div>;
  }

  return (
    <>
      <header className="topbar">
        <div className="shell topbar-content">
          <div className="brand"><span className="brand-mark" aria-hidden="true">↶</span> iCloud Recovery</div>
          {data?.demo
            ? <a className="button secondary compact open-icloud" href="https://www.icloud.com/recovery/" target="_blank" rel="noopener noreferrer">Open iCloud</a>
            : <button type="button" className="button secondary compact open-icloud"
                disabled={!data || Boolean(pending) || activeJob?.action === "connect"}
                onClick={() => void submit("connect")}>Open iCloud</button>}
          <div className={`connection ${connected ? "online" : watchingLogin ? "waiting" : ""}`}>
            <span className="status-dot" aria-hidden="true" />{data ? connectionText : "Checking connection"}
          </div>
        </div>
      </header>

      <main className="shell workspace">
        <section className="workspace-heading" aria-labelledby="heading">
          <div>
            <h1 id="heading">Recover your files</h1>
            <p>Search your local catalog and restore deleted files to iCloud Drive.</p>
          </div>
          <div className="main-actions">
            {data && (data.current + data.recoverable + data.restored + data.deleted > 0 || data.currentSyncedAt || data.driveCheckpoint || data.checkpoint || data.syncedAt) &&
              <button className="button secondary" disabled={busy} onClick={() => {
                const count = number.format(data.current + data.recoverable + data.restored + data.deleted);
                if (window.confirm(`Clear all ${count} cached items for this account? This clears local restore and deletion history and sync progress.`)) {
                  void submit("clear", { revision: data.revision });
                }
              }}>Clear local catalog</button>}
            {view === "restored" && Boolean(data?.restored) && <button className="button secondary"
              disabled={busy || !connected} onClick={() => void submit("resolveRestoredFolders", { background: true })}>
              Resolve missing paths
            </button>}
            {(job?.resumeInPlace || activeJob?.action === "syncCurrent" || activeJob?.action === "sync") &&
              <button className="button secondary" disabled={Boolean(pending || job?.stopRequested)}
                onClick={() => void submit("stop", { target: job?.action })}>{job?.stopRequested ? "Stopping…" : "Stop sync"}</button>}
            {job?.resumeInPlace ?
              <button className="button primary" disabled={Boolean(pending)} onClick={() => void submit("resumeDrive")}>Resume Drive sync</button>
              : activeJob && (activeJob.action === "syncCurrent" || activeJob.pauseRequested !== undefined) ?
              <button className="button primary" disabled={Boolean(pending || activeJob.pauseRequested || activeJob.stopRequested)} onClick={() => void submit("pause")}>
                {pending === "pause" || activeJob.pauseRequested ? "Pausing…" : "Pause sync"}
              </button> : view === "current" ?
              <button className="button primary" disabled={busy || !connected} onClick={() => void submit("syncCurrent")}>{data?.driveCheckpoint ? "Resume Drive sync" : "Sync current files"}</button>
              : (connected || data?.checkpoint || data?.syncedAt) &&
              <button className="button primary" disabled={busy || !connected} onClick={() => void submit("sync")}>
                <span aria-hidden="true">↻</span> {syncAction}
              </button>}
          </div>
        </section>

        <dl className="metrics" aria-label="Catalog overview">
          <div><dt>Recoverable items</dt><dd>{data ? number.format(data.recoverable) : "—"}</dd></div>
          <div><dt>Restored items</dt><dd>{data ? number.format(data.restored) : "—"}</dd></div>
          <div><dt>Permanently deleted</dt><dd>{data ? number.format(data.deleted) : "—"}</dd></div>
          <div><dt>{view === "current" ? "Last Drive sync" : "Last recovery sync"}</dt><dd className="metric-date">{lastSync ? <time dateTime={lastSync}>{syncDate.format(new Date(lastSync))}</time> : "—"}</dd></div>
        </dl>

        <div className="status-notices">
          {loadError && <div className="notice negative" role="alert"><span>{loadError}</span><button className="button secondary compact" onClick={() => setRefresh((value) => value + 1)}>Retry</button></div>}
          {message && <div className="notice negative" role="alert"><span>{message}</span></div>}
          {progress && <div className="notice job" role="status">
            <div><strong>{progress.title}</strong><span>{progress.detail}</span></div>
            {activeJob && <JobProgressBar job={activeJob} />}
          </div>}
          {fileProgress && fileJob && <div className="notice job" role="status">
            <div><strong>{fileProgress.title}</strong><span>{fileProgress.detail}</span></div>
            <JobProgressBar job={fileJob} />
          </div>}
          {refreshJob && <div className={`notice ${refreshJob.state === "running" ? "job" : refreshJob.state === "error" ? "negative" : "positive"}`} role={refreshJob.state === "error" ? "alert" : "status"}>
            {refreshJob.state === "running" ? jobProgress(refreshJob).detail : refreshJob.message}
          </div>}
          {fileJob?.state === "done" && <div className="notice positive" role="status">{fileJob.message}</div>}
          {fileJob?.state === "error" && <div className="notice negative" role="alert">{fileJob.message}</div>}
          {watchingLogin && !activeJob && <div className="notice" role="status">Sign in to Apple in Chrome, then open <strong>Restore Files</strong> in Data Recovery.</div>}
          {job?.resumeInPlace && <div className="notice" role="status">
            Drive sync paused after {number.format(job.pages)} folders. Keep the local server running to resume this scan.
          </div>}
          {data?.driveCheckpoint && view === "current" && !busy && <div className="notice">
            <span>Drive sync paused after {number.format(data.driveCheckpoint.folders)} folders. Progress for {number.format(data.driveCheckpoint.files)} files is saved locally.</span>
            <button className="button secondary compact" onClick={() => void submit("stop", { target: "syncCurrent", revision: data.revision })}>Stop Drive sync</button>
            {connected && <button className="button secondary compact" onClick={() => void submit("syncCurrent", { restart: true })}>Start Drive sync over</button>}
          </div>}
          {data?.checkpoint && !busy && <div className="notice">
            <span>Sync paused after {number.format(data.checkpoint.pages)} pages. {number.format(data.checkpoint.count)} indexed items are saved locally.</span>
            <button className="button secondary compact" onClick={() => void submit("stop", { target: "sync", revision: data.revision })}>Stop recovery sync</button>
            {connected && <button className="button secondary compact" onClick={() => void submit("sync", { restart: true })}>Start sync over</button>}
          </div>}
          {job?.state === "stopped" && !busy && <div className="notice" role="status">{job.message}</div>}
          {job?.state === "done" && job.action !== "connect" && !busy && <div className="notice positive" role="status">{job.message}</div>}
        </div>

        <section className="catalog" aria-labelledby="catalog-heading">
          <div className="catalog-heading">
            <h2 id="catalog-heading">File catalog</h2>
            <div className="view-switch" role="group" aria-label="Catalog view">
              <button aria-pressed={view === "current"} onClick={() => changeView("current")}>Current</button>
              <button aria-pressed={view === "recoverable"} onClick={() => changeView("recoverable")}>Recoverable</button>
              <button aria-pressed={view === "restored"} onClick={() => changeView("restored")}>Restored</button>
              <button aria-pressed={view === "deleted"} onClick={() => changeView("deleted")}>Deleted</button>
            </div>
          </div>
          <div className="filter-card">
            <div className="filter-card-header">
              <button type="button" className="filter-card-toggle" aria-expanded={!search.filtersCollapsed}
                aria-controls="catalog-filters" onClick={() => updateSearch({ filtersCollapsed: !search.filtersCollapsed })}>
                Filters
              </button>
              <button type="button" className="button primary compact" aria-label="Refresh filters" disabled={reversedDates} onClick={() => applyFilters(rows, true)}>
                <ActionIcon path={refreshIconPath} />Refresh
              </button>
            </div>
            <div className="filters" id="catalog-filters" hidden={search.filtersCollapsed === true}>
              <div className="search-rows">
                {rows.map((row, index) => <div className="search-row" key={row.id} role="group" aria-label={`Search row ${index + 1}`}>
                  <div className="search-field">
                    <span className="search-icon" aria-hidden="true" />
                    <input type="search" aria-label={`Pattern ${index + 1}`} aria-describedby={patternError ? "pattern-error" : undefined}
                      placeholder={row.regex ? "Enter a regular expression" : "Search files or paths"} value={row.query}
                      onKeyDown={applyOnEnter}
                      maxLength={200} onChange={(event) => updateRow(row.id, { query: event.target.value })} />
                    {row.query && <button type="button" className="clear-search" aria-label="Clear pattern" onClick={() => updateRow(row.id, { query: "" })}>×</button>}
                  </div>
                  <select aria-label={`Recent searches for row ${index + 1}`} value=""
                    onFocus={() => {
                      const entries = readSearchHistory(view, recent.current[view] ?? []);
                      setSuggestionsByTab(previous => ({ ...previous, [view]: entries }));
                    }}
                    onChange={event => {
                      if (event.target.value === "clear") {
                        historyRequest.current = null;
                        saveRecentSearches(view, []);
                        return;
                      }
                      const saved = suggestions[Number(event.target.value)];
                      if (saved) updateRow(row.id, saved);
                    }}>
                    <option value="" disabled>Recent searches</option>
                    {suggestions.map((entry, i) => <option key={JSON.stringify(entry)} value={i}>
                      {entry.query}{entry.regex && " · Regex"}{entry.exclude && " · Exclude"}
                    </option>)}
                    {suggestions.length > 0 && <option value="clear">Clear recent searches</option>}
                  </select>
                  <div className="regex-options">
                    <label className="search-option-tip">
                      <input type="checkbox" aria-label={`Enable search row ${index + 1}`} checked={row.enabled !== false}
                        aria-describedby={`enabled-tip-${row.id}`}
                        onChange={(event) => updateRow(row.id, { enabled: event.target.checked })} />
                      <span role="tooltip" id={`enabled-tip-${row.id}`}>
                        {row.enabled !== false ? "Disable this search" : "Enable this search"}
                      </span>
                    </label>
                    <label title="Regular expression">
                      <input type="checkbox" aria-label="Regular expression" checked={row.regex}
                        onChange={(event) => updateRow(row.id, { regex: event.target.checked })} />
                      <code aria-hidden="true">.*</code>
                    </label>
                    <label className="search-option-tip">
                      <input type="checkbox" aria-label="Exclude matches" checked={row.exclude}
                        onChange={(event) => updateRow(row.id, { exclude: event.target.checked })} />
                      <ActionIcon path="M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0Z M8 12h8" />
                      <span role="tooltip">Exclude matches</span>
                    </label>
                  </div>
                  {rows.length > 1 && <button className="button secondary compact" aria-label={`Remove search row ${index + 1}`} onClick={() => updateSearch({ rows: rows.filter((item) => item.id !== row.id) })}>−</button>}
                </div>)}
              </div>
              {view !== "current" && <div className="deleted-range" role="group" aria-label="Original deletion date">
                <label>Deleted from <input type="date" value={fromDay} max={throughDay || undefined}
                  onChange={event => updateSearch({ fromDay: event.target.value })} onKeyDown={applyOnEnter} /></label>
                <label>Deleted through <input type="date" value={throughDay} min={fromDay || undefined}
                  onChange={event => updateSearch({ throughDay: event.target.value })} onKeyDown={applyOnEnter} /></label>
                {reversedDates && <span role="alert">The end date must be on or after the start date.</span>}
              </div>}
              <div className="filter-tools">
                <button className="button secondary compact" onClick={() => updateSearch({ rows: [...rows, { ...emptyRule, id: Math.max(...rows.map(row => row.id)) + 1 }] })}><ActionIcon path="M12 5v14 M5 12h14" />Add search</button>
                <details key={view} className="type-filter" ref={typeDropdown}
                  onToggle={event => { if (!event.currentTarget.open) applyFileTypesOnClose(); }}>
                  <summary>File types <span>{draftTypes.length || "All"}</span></summary>
                  <div className="type-options" role="group" aria-label="Include file types">
                    <button className="text-button" onClick={() => {
                      if (draftTypes.length) editFileTypes([]);
                      const dropdown = typeDropdown.current;
                      if (dropdown) {
                        dropdown.open = false;
                        dropdown.querySelector("summary")?.focus();
                      }
                    }}>Show all types</button>
                    {Array.from(new Set([...(results?.availableTypes ?? []), ...draftTypes])).sort().map((type) =>
                      <label key={type}><input type="checkbox" checked={draftTypes.includes(type)}
                        onChange={(event) => editFileTypes(event.target.checked ? [...draftTypes, type] : draftTypes.filter(item => item !== type))} />
                        {type ? `.${type}` : "No extension"}{results && !results.availableTypes.includes(type) && " (0 matches)"}</label>)}
                  </div>
                </details>
              </div>
            </div>
          </div>

          {patternError && <p id="pattern-error" className="notice negative" role="alert">Invalid regular expression. {patternError}</p>}

          {supportsSelection && selectedCount > 0 && <div className="selection-bar">
            <div className="selection-info">
              <strong>{number.format(selectedCount)} selected</strong>
              {!folder && !recoveryScanning && !selectAll && pageChecked && results && results.total > selectedCount && results.revision &&
                <button className="text-button" onClick={() => setSelection({ revision: results.revision!, all: true, ids: new Set() })}>Select all {number.format(results.total)} matches</button>}
              <button className="text-button" onClick={() => setSelection(null)}>Clear selection</button>
              {!connected && <span className="muted">Connect to iCloud to use selection actions.</span>}
              {view === "recoverable" && connected && data?.checkpoint && !recoveryScanning && <span className="muted">Finish syncing to restore or delete.</span>}
            </div>
            <div className="selection-actions" role="group" aria-label="Actions for selected files">
              {selectionActions.filter(({ action }) => view === "recoverable" || action === "refresh").map(({ action, label, path }) =>
                <button key={action} type="button" className="button secondary compact"
                  disabled={!connected || !selectable || (action === "refresh" ? !canRefresh : !canActOnSelection)}
                  onClick={() => chooseSelectionAction(action)}>
                  <ActionIcon path={path} />{view === "restored" ? "Refresh folder paths" : label}
                </button>
              )}
            </div>
          </div>}

          {folder && folder.length > 0 && <nav className="folder-trail" aria-label="Folder path">
            {[ "All folders", ...folder ].map((part, index) =>
              <span key={index}>{index > 0 && <span aria-hidden="true"> / </span>}
                {index === folder.length ? <strong aria-current="location">{part || "Path unavailable"}</strong> :
                  <button className="text-button" onClick={() => browseFolder(folder.slice(0, index))}>{part || "Path unavailable"}</button>}
              </span>
            )}
          </nav>}
          {renderPagination("top")}
          <div ref={fileList} className="file-list" data-height={typeof tableHeight === "number" ? "rows" : tableHeight} role="region" aria-label="File table" tabIndex={0} aria-busy={!results && !loadError && !patternError}>
            <table data-view={view} key={view + (folder ? "-folders" : "-table")}>
              <thead><tr>
                {supportsSelection && <ResizableHeader label="Selection" minWidth={40} className="check-cell">
                  <input ref={headerCheckbox} type="checkbox" aria-label="Select all items on this page" checked={pageChecked} disabled={!selectable || !visible.length} onChange={(event) => setChecked(visible.map(({ id }) => id), event.target.checked)} />
                </ResizableHeader>}
                <ResizableHeader {...sortHeader("name", "nameDesc")} label="File name" minWidth={90} />
                <ResizableHeader {...sortHeader("type", "typeDesc")} label="Type" minWidth={60} className="file-type-cell" />
                {!folder && <ResizableHeader {...sortHeader("path", "pathDesc")} label="Path" minWidth={64} className="path-cell" />}
                <ResizableHeader {...sortHeader("oldest", "newest", "newest")} label={view === "current" ? "Modified" : view === "restored" ? "Restored" : view === "deleted" ? "Permanently deleted" : "Deleted"} minWidth={105} className="date-cell" title={view === "recoverable" ? "Uses the tombstone change time when the deletion time is unavailable." : undefined} />
                <ResizableHeader {...sortHeader("smallest", "size", "size")} label="Size" minWidth={84} className="size-cell" />
                {view === "recoverable" ? <ResizableHeader label="Actions" minWidth={140} className="row-actions-cell" /> : view !== "current" && <ResizableHeader {...sortHeader("unconfirmed", "confirmed", "confirmed")} label="Confirmation" minWidth={110} />}
                {view === "restored" && <ResizableHeader label="Actions" minWidth={64} />}
              </tr></thead>
              <tbody>
                {folder && folders.map(({ name, count }) => <tr key={JSON.stringify(["folder", name])}>
                  <td colSpan={columnCount} className="folder-cell">
                    <button onClick={() => browseFolder([...folder, name])}>
                      <ActionIcon path="M3 6h6l2 3h10v11H3z" />
                      <strong>{name || "Path unavailable"}</strong>
                      <span>{number.format(count)} {count === 1 ? "item" : "items"}</span>
                      <ActionIcon path="m9 6 6 6-6 6" />
                    </button>
                  </td>
                </tr>)}
                {visible.map((file) => {
                  const extension = file.fileType?.toUpperCase() ?? "";
                  const typeBadge = <span className={`file-icon ${["JPG", "PNG", "HEIC", "MOV", "MP4"].includes(extension) ? "media" : ["XLSX", "CSV", "NUM"].includes(extension) ? "sheet" : ""}`} aria-hidden="true">{extension.slice(0, 4)}</span>;
                  const date = view === "current" ? file.modifiedAt : view === "restored" ? file.restoredAt : view === "deleted" ? file.purgedAt : file.deletedAt;
                  return <tr key={file.id} className={supportsSelection && selectAll !== selectedIds.has(file.id) ? "checked-row" : undefined}>
                    {supportsSelection && <td className="check-cell"><input type="checkbox" aria-label={`Select ${file.name}`} checked={selectAll !== selectedIds.has(file.id)} disabled={!selectable} onChange={(event) => setChecked([file.id], event.target.checked)} /></td>}
                    <td className="file-label"><span title={file.name}>{file.name}</span></td>
                    <td className="file-type-cell" aria-label={extension || "No extension"} title={extension || "No extension"}>{typeBadge}</td>
                    {!folder && <td className="path-cell">{file.path || <span aria-label="Path unavailable" title="Path unavailable">—</span>}</td>}
                    <td className="date-cell">{date ? <time dateTime={date}>{shortDate.format(new Date(date))}</time> : "—"}</td>
                    <td className="size-cell">{formatSize(file.bytes)}</td>
                    {view === "recoverable" ? <td className="row-actions-cell">
                      <div className="row-actions">
                        {selectionActions.map(({ action, label, path }) =>
                          <button key={action} type="button" className="button secondary compact"
                            aria-label={`${label} ${file.name}`} title={`${label} ${file.name}`}
                            disabled={!connected || !selectable || (action === "refresh" ? !canRefresh : !canActOnSelection)}
                            onClick={() => runFileAction(action, { ids: [file.id] }, 1, file.name)}>
                            <ActionIcon path={path} />
                          </button>
                        )}
                      </div>
                    </td> : view !== "current" && <td>{file.purgedAt || file.restoreConfirmed ? "Confirmed" : "Unconfirmed"}</td>}
                    {view === "restored" && <td><div className="row-actions">
                      <button type="button" className="button secondary compact" disabled={!connected || !canRefresh}
                        title={`Refresh folder path for ${file.name}`} aria-label={`Refresh folder path for ${file.name}`}
                        onClick={() => void submit("resolveRestoredFolders", { itemId: file.id, background: true })}>
                        <ActionIcon path={refreshIconPath} />
                      </button>
                    </div></td>}
                  </tr>;
                })}
                {!visible.length && !folders.length && <tr><td colSpan={columnCount}>
                  <div className="empty-state">
                    <span className="empty-icon" aria-hidden="true">{results && hasPattern ? "⌕" : "↶"}</span>
                    <strong>{patternError ? "Edit the pattern to search" : !results ? (loadError ? "Catalog unavailable" : "Loading catalog…") : folder?.length ? "No matching items in this folder" : hasPattern || fileTypes.length || deletedRange.deletedFrom || deletedRange.deletedBefore ? "No matching files" : view === "current" ? data?.currentSyncedAt ? "No current files" : "Current files haven’t been synced yet" : view === "deleted" ? "No permanently deleted items yet" : view === "restored" ? "No restored items yet" : needsSetup ? "Your catalog is empty" : "No recoverable items"}</strong>
                    {results && <p>{deletedRange.deletedFrom || deletedRange.deletedBefore ? "Try changing the deletion date range." : fileTypes.length ? "Try changing the included file types or search." : hasPattern ? "Try a different filename or folder path." : view === "current" ? connected ? "Choose Sync current files to read your iCloud Drive listing." : "Connect to iCloud to sync current files." : view === "deleted" ? "Items appear here when iCloud confirms permanent deletion." : view === "restored" ? "Items appear here once their restore is confirmed." : needsSetup ? connected ? "Sync files to start indexing your recovery list." : "Connect to iCloud to sync your recovery list into SQLite." : null}</p>}
                  </div>
                </td></tr>}
              </tbody>
            </table>
          </div>

          {renderPagination("bottom")}
        </section>
        <footer className="workspace-footer">Local SQLite cache <span aria-hidden="true">·</span> {data?.demo ? "Sample files" : "Recovery metadata on this device"}</footer>
      </main>

      <dialog className="review-dialog" ref={reviewDialog} aria-labelledby="review-heading" onClose={() => setReview(null)}>
        <form onSubmit={confirmSelection}>
          <h2 id="review-heading">{review?.action === "delete" ? "Permanently delete" : "Restore"} {review?.fileName || `${number.format(review?.count ?? 0)} ${review?.count === 1 ? "item" : "items"}`}?</h2>
          <p>{data?.demo ? "This action affects the demo catalog only." : review?.action === "delete"
            ? "This permanently removes the selected files from iCloud Recovery. This cannot be undone."
            : "iCloud will try to return the selected items to their original locations."}</p>
          <div className="dialog-actions">
            <button type="button" className="button secondary" autoFocus onClick={() => reviewDialog.current?.close()}>Cancel</button>
            <button type="submit" className="button primary" disabled={!canActOnSelection || review?.revision !== data?.revision}>{review?.action === "delete" ? "Permanently delete" : "Restore items"}</button>
          </div>
        </form>
      </dialog>
    </>
  );
}

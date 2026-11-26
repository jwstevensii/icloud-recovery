import { setTimeout as delay } from "node:timers/promises";
import { after } from "next/server";
import { isSearchRules, normalizeQuery, pageSizes, sorts, type CatalogStatus, type Job, type SelectionRequest, type Sort } from "@/recovery";
import { InvalidPattern, beginScan, clearCatalog, discardSyncCheckpoint, driveCheckpointStatus, loadDriveCheckpoint, replaceCurrentFiles, demo, folderLookupInputs, getAccount, lockCatalog, markRestored, purgeTargets, markPurged, readFiles, recoverableCount, resolveSelection, demoUnavailableIds, savePage, saveRefreshedFiles, storeFolderPaths, restoredFolderInputs, saveRestoredPaths, lastRestoreResponse, folderResponsesSince } from "@/server/catalog";
import { checkSession, connectionStatus, currentSession, focusAppleWindow, openApple, pauseExistingDriveScan, stopExistingDriveScan, purgeAppleBatch, readApplePage, readDriveFolders, readCurrentFiles, RecoveryError, restoreAppleBatchResult, type Session } from "@/server/icloud";
import { resolveFolderPaths } from "@/server/paths";

const batchSize = 50;
const restoreConcurrency = 3;
const foldersPerPass = 100;
const foldersPerRequest = 15;
const maxBodySize = 8 * 1024 * 1024;

declare global {
  var recoveryJob: Job | undefined;
  var recoverySync: { job: Job; owner: string } | undefined;
  var restoring: { job: Job; owner: string } | undefined;
  var concurrentRefresh: Job | undefined;
  var refreshFinished: Promise<void> | undefined;
  var concurrentFileJob: Job | undefined;
  var fileActionFinished: Promise<void> | undefined;
  var recoveryEstimates: WeakMap<Job, EstimateSample> | undefined;
}

type EstimatePhase = NonNullable<Job["eta"]>["phase"];
type ProgressPoint = { at: number; completed: number; files: number };
type EstimateSample = { phase: EstimatePhase; points: ProgressPoint[]; total: number; firstBatchPending: boolean };
const estimates = globalThis.recoveryEstimates ??= new WeakMap<Job, EstimateSample>();

function recordProgress(job: Job, phase: EstimatePhase, completed: number, total: number, observed = false) {
  const now = performance.now();
  const point = { at: now, completed, files: phase === "restore" ? job.confirmed : job.processed };
  const sample = estimates.get(job);
  const last = sample?.points.at(-1);
  if (!sample || !last || sample.phase !== phase || completed < last.completed) {
    estimates.set(job, { phase, points: [point], total, firstBatchPending: observed });
    return;
  }
  sample.total = total;
  if (completed === last.completed) return;
  const points = sample.points;
  // Attaching halfway through a batch gives us no timing for its first part.
  if (sample.firstBatchPending) {
    sample.firstBatchPending = false;
    points[0] = point;
    return;
  }
  points.push(point);
  // Keep one boundary sample before the window to measure complete intervals.
  while (points.length > 2 && points[1].at <= now - 120_000) points.shift();
  const elapsed = now - points[0].at;
  if (elapsed > 0) {
    const rate = (point.files - points[0].files) * 60_000 / elapsed;
    if (phase === "restore") job.restoredPerMinute = rate;
    if (phase === "drive" || phase === "index") job.syncedPerMinute = rate;
  }
}

const legacyFolders = new WeakMap<Job, { pending: Set<string>; total: number; cursor: number; started: number; updated: number }>();

function legacyFolderSnapshot(job: Job, owner: string) {
  let progress = legacyFolders.get(job);
  if (!progress) {
    const response = lastRestoreResponse(owner);
    if (!response) return job;
    const { missing, cached } = restoredFolderInputs(owner);
    const pending = new Set([...missing, ...cached]);
    const started = Date.parse(response.receivedAt);
    progress = { pending, total: pending.size, cursor: response.id, started, updated: started };
    legacyFolders.set(job, progress);
  }
  for (const row of folderResponsesSince(owner, progress.cursor)) {
    progress.cursor = row.id;
    if (row.folderId && progress.pending.delete(row.folderId)) progress.updated = Date.parse(row.receivedAt);
  }
  const left = progress.pending.size;
  const checked = progress.total - left;
  const duration = progress.updated - progress.started;
  const atBatch = checked && duration > 0 ? left * duration / checked : 0;
  const remaining = atBatch - (Date.now() - progress.updated);
  return { ...job, folderProgress: { checked, total: progress.total }, eta: { phase: "folders" as const, totalKnown: left > 0, waiting: atBatch > 0 && remaining <= 0,
    seconds: atBatch > 0 ? Math.ceil((remaining > 0 ? remaining : atBatch) / 1000) : null } };
}

function jobSnapshot(job?: Job, owner?: string) {
  if (!job || job.state !== "running" || job.pauseRequested || job.stopRequested) {
    if (job) estimates.delete(job);
    return job ?? null;
  }
  if (job.retryAt) {
    const seconds = Math.max(0, Math.ceil((job.retryAt - Date.now()) / 1000));
    return { ...job, message: `iCloud is overloaded. Retrying in ${seconds}s.` };
  }
  // Observe jobs that were already running when the server code reloaded.
  if (job.action === "restore" && job.processed < job.total) {
    recordProgress(job, "restore", job.processed, job.total, true);
  } else if (job.action === "syncCurrent" && job.pages > 0) {
    recordProgress(job, "drive", job.pages, estimates.get(job)?.total ?? 0, true);
  } else if (job.action === "sync" && job.pages > 0 && !job.message) {
    recordProgress(job, "index", job.processed, estimates.get(job)?.total ?? 0, true);
  }
  const sample = estimates.get(job);
  if (owner && job.action === "restore" && job.message === "Looking up restored folders" &&
      job.lastConfirmationMs === undefined && sample?.phase !== "folders") return legacyFolderSnapshot(job, owner);
  if (!sample || (sample.phase === "restore" && job.processed === job.total)) return job;
  const first = sample.points[0];
  const last = sample.points[sample.points.length - 1];
  const left = sample.total - last.completed;
  const elapsed = last.at - first.at;
  const idle = performance.now() - last.at;
  const advanced = last.completed - first.completed;
  const remaining = advanced > 0 ? left * elapsed / advanced - idle : 0;
  const averageInterval = elapsed / Math.max(1, sample.points.length - 1);
  const waiting = left > 0 && advanced > 0 && (remaining <= 0 || idle > Math.max(15_000, 3 * averageInterval));
  return { ...job, folderProgress: sample.phase === "folders" ? { checked: last.completed, total: sample.total } : undefined,
    eta: { phase: sample.phase, totalKnown: left > 0, waiting,
    seconds: left > 0 && elapsed > 0 && advanced > 0 ? Math.ceil((waiting ? left * elapsed / advanced : remaining) / 1000) : null } };
}

function cleanFinishedPauseRequest() {
  const pending = globalThis.pendingDrivePause;
  if (pending?.job.stopRequested && pending.job.state === "error") markStopped(pending.job);
  if (pending && (pending.job !== globalThis.recoveryJob || ["done", "error", "stopped"].includes(pending.job.state))) pending.release();
}

function markStopped(job: Job) {
  job.state = "stopped";
  job.message = job.action === "syncCurrent" ? "Drive sync stopped." : "Recovery sync stopped.";
  delete job.resumeInPlace;
  delete job.pauseRequested;
}

function checkStop(job: Job) {
  if (job.stopRequested) throw new RecoveryError("Sync stopped.");
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" } });
}

function local(request: Request, write = false) {
  const host = request.headers.get("host");
  const site = request.headers.get("sec-fetch-site");
  if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || (site && !["same-origin", "none"].includes(site))) return false;
  return !write || (request.headers.get("origin") === `http://${host}` &&
    request.headers.get("content-type")?.split(";")[0].trim() === "application/json");
}

function parseDeletedRange(from: unknown, before: unknown) {
  function isBound(value: unknown): value is string | undefined {
    if (value === undefined) return true;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  }
  if (!isBound(from) || !isBound(before) || (from && before && from >= before)) return null;
  return { deletedFrom: from, deletedBefore: before };
}

export function GET(request: Request) {
  if (!local(request)) return json({ error: "Open the recovery app at 127.0.0.1." }, 403);
  cleanFinishedPauseRequest();
  const params = new URL(request.url).searchParams;
  const mode = params.get("mode") ?? "text";
  if (mode !== "text" && mode !== "regex" && mode !== "exclude") return json({ error: "Invalid search mode." }, 400);
  const query = normalizeQuery(params.get("q") ?? "", mode);
  let rules;
  if (params.has("rules")) {
    try {
      const value: unknown = JSON.parse(params.get("rules")!);
      if (!isSearchRules(value)) throw new Error();
      rules = value;
    } catch {
      return json({ error: "Invalid search rows." }, 400);
    }
  }
  const requestedView = params.get("view");
  const view = requestedView === "current" || requestedView === "deleted" || requestedView === "restored" ? requestedView : "recoverable";
  const range = parseDeletedRange(params.get("deletedFrom") ?? undefined, params.get("deletedBefore") ?? undefined);
  if (!range || (view === "current" && (range.deletedFrom || range.deletedBefore))) return json({ error: "Invalid deletion date range." }, 400);
  const requestedSort = params.get("sort") as Sort;
  const sort = sorts.includes(requestedSort) ? requestedSort : "newest";
  const requestedSize = Number(params.get("size")) as (typeof pageSizes)[number];
  const size = pageSizes.includes(requestedSize) ? requestedSize : pageSizes[0];
  const requestedPage = Number(params.get("page"));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const folder = params.get("layout") === "folders" ? params.getAll("folder") : undefined;
  const account = getAccount(currentSession()?.owner);
  const status: CatalogStatus = {
    catalogVersion: JSON.stringify([account?.revision, account?.scan, account?.pages]),
    syncedAt: account?.syncedAt ?? null,
    revision: account?.revision ?? null,
    driveCheckpoint: account ? driveCheckpointStatus(account.owner) ?? null : null,
    checkpoint: account?.scan ? { count: account.fetched, pages: account.pages } : null,
    connection: connectionStatus(),
    job: jobSnapshot(globalThis.recoveryJob, account?.owner),
    canActDuringSync: globalThis.recoverySync?.owner === account?.owner && globalThis.recoverySync?.job.state === "running",
    canRefreshDuringRestore: globalThis.restoring?.owner === account?.owner && globalThis.restoring?.job.state === "running",
    refreshJob: globalThis.concurrentRefresh ?? null,
    fileJob: jobSnapshot(globalThis.concurrentFileJob, account?.owner),
    demo,
  };
  if (params.get("since") === status.catalogVersion) return json(status);
  let results;
  try {
    results = readFiles(account, view, query, sort, page, size, mode, params.getAll("type"), rules, folder, range);
  } catch (error) {
    if (error instanceof InvalidPattern) return json({ error: error.message }, 400);
    throw error;
  }
  return json({ ...results, ...status });
}

async function resolveRecoverableBatch(session: Session, { known, missing }: ReturnType<typeof folderLookupInputs>) {
  const batches = [];
  for (let i = 0; i < missing.length; i += foldersPerRequest) {
    batches.push(resolveFolderPaths({ known, missing: missing.slice(i, i + foldersPerRequest) },
      (ids) => readDriveFolders(session, ids)));
  }
  const results = await Promise.all(batches);
  const paths = new Map(results.flatMap((result) => [...result.paths]));
  return {
    updated: storeFolderPaths(session.owner, paths),
    interrupted: results.some((result) => result.interrupted),
  };
}

async function syncCatalog(job: Job, session: Session, restart: boolean) {
  let account = beginScan(session.owner, restart);
  const recovered = demo ? demoUnavailableIds(session.owner) : new Set<string>();
  const expectedItems = demo ? 52_480 - recovered.size : account.syncedAt ? recoverableCount(session.owner) : 0;
  job.processed = account.fetched;
  job.pages = account.pages;
  recordProgress(job, "index", account.fetched, expectedItems);
  do {
    checkStop(job);
    if (job.pauseRequested) {
      job.state = "paused";
      return;
    }
    const page = await readApplePage(session, account.cursor, recovered);
    // The last page removes unseen files. Keep their metadata until Apple confirms
    // any action that already captured those IDs.
    if (!page.cursor) {
      while (globalThis.fileActionFinished) await globalThis.fileActionFinished;
    }
    checkSession(session);
    checkStop(job);
    account = savePage(account, page.files, page.cursor);
    job.processed = account.fetched;
    job.pages = account.pages;
    recordProgress(job, "index", account.fetched, expectedItems);
  } while (account.cursor);
  delete job.pauseRequested;
  job.message = `Synced ${job.processed.toLocaleString("en-US")} recoverable items.`;
  if (!demo) {
    const input = folderLookupInputs(session.owner);
    if (!input.missing.length) return;
    const syncMessage = job.message;
    job.message = "Resolving original folders";
    recordProgress(job, "folders", 0, input.missing.length);
    for (let i = 0; i < input.missing.length; i += foldersPerPass) {
      checkStop(job);
      const missing = input.missing.slice(i, i + foldersPerPass);
      const result = await resolveRecoverableBatch(session, { known: input.known, missing });
      recordProgress(job, "folders", i + missing.length, input.missing.length);
      if (result.interrupted) {
        job.message = `${syncMessage} Folder lookup paused.`;
        return;
      }
    }
    job.message = syncMessage;
  }
}

async function resolveRestoredFolders(session: Session, confirmedIds?: string[], job?: Job, refreshExisting = false) {
  const input = restoredFolderInputs(session.owner, confirmedIds, refreshExisting);
  let completed = 0;
  const known = new Set(input.missing);
  if (job) recordProgress(job, "folders", 0, known.size);
  const { paths, interrupted } = await resolveFolderPaths({ known: [], missing: input.missing }, async ids => {
    for (const id of ids) known.add(id);
    const folders = await readDriveFolders(session, ids);
    completed += ids.length;
    if (job) recordProgress(job, "folders", completed, known.size);
    return folders;
  });
  checkSession(session);
  const result = saveRestoredPaths(session.owner, input.cached, paths, confirmedIds, refreshExisting);
  return { ...result, interrupted };
}

async function refreshSelection(job: Job, session: Session, ids: string[]) {
  const remaining = new Set(ids);
  const seen = new Set<string>();
  const folderPaths = new Map<string, string | undefined>();
  const skipped = demo ? demoUnavailableIds(session.owner) : new Set<string>();
  let unresolved = 0;
  type Page = Awaited<ReturnType<typeof readApplePage>>;
  async function saveMatches(matches: Page["files"]) {
    if (!matches.length) return;
    const parents = new Set(matches.map((file) => file.parentId).filter((id): id is string => Boolean(id)));
    const missing = [...parents].filter((id) => !folderPaths.has(id));
    const { paths, interrupted } = await resolveFolderPaths({ known: [], missing }, (ids) => readDriveFolders(session, ids), 4);
    for (const id of missing) {
      if (paths.has(id) || !interrupted) folderPaths.set(id, paths.get(id));
    }
    for (const file of matches) {
      file.path = folderPaths.get(file.parentId ?? "") || file.path;
      if (!file.path) unresolved++;
    }
    checkSession(session);
    job.processed += saveRefreshedFiles(session.owner, matches);
  }

  let page = await readApplePage(session, null, skipped);
  while (true) {
    job.pages++;
    const matches = page.files.filter((file) => remaining.delete(file.id));
    const cursor = page.cursor;
    if (!cursor || !remaining.size || seen.has(cursor)) {
      await saveMatches(matches);
      if (cursor && remaining.size && seen.has(cursor)) throw new RecoveryError("iCloud repeated a recovery page.");
      break;
    }
    seen.add(cursor);
    // The next cursor is known. Fetch its page while resolving this page's folders.
    const [saved, next] = await Promise.allSettled([saveMatches(matches), readApplePage(session, cursor, skipped)]);
    if (saved.status === "rejected") throw saved.reason;
    if (next.status === "rejected") throw next.reason;
    page = next.value;
  }
  job.message = `Refreshed ${job.processed.toLocaleString("en-US")} of ${job.total.toLocaleString("en-US")} selected items.`;
  if (unresolved) job.message += ` A current folder path was unavailable for ${unresolved}.`;
  if (remaining.size) job.message += ` iCloud did not return ${remaining.size} selected items.`;
}

async function restore(job: Job, session: Session, ids: string[]) {
  const started = performance.now();
  recordProgress(job, "restore", 0, ids.length);
  const confirmedIds: string[] = [];
  let offset = 0;
  let stopped = false;
  const rejectedBatches: string[][] = [];
  async function send(batch: string[]) {
    const { confirmed, overloaded } = await restoreAppleBatchResult(session, batch);
    markRestored(session.owner, confirmed);
    if (confirmed.length) job.lastConfirmationMs = Math.round(performance.now() - started);
    confirmedIds.push(...confirmed);
    job.confirmed += confirmed.length;
    // Rejected items remain pending until their retry reaches a final result.
    job.processed += batch.length - overloaded.length;
    recordProgress(job, "restore", job.processed, job.total);
    return overloaded;
  }
  function nextBatch() {
    const batch = ids.slice(offset, offset + batchSize);
    offset += batch.length;
    return batch;
  }
  async function worker() {
    try {
      while (!stopped && offset < ids.length) {
        const overloaded = await send(nextBatch());
        if (overloaded.length) {
          stopped = true;
          rejectedBatches.push(overloaded);
          job.message = "iCloud is overloaded. Waiting for in-flight requests.";
        }
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  }
  const workers = Math.min(restoreConcurrency, Math.ceil(ids.length / batchSize));
  const settled = await Promise.allSettled(Array.from({ length: workers }, worker));
  const failure = settled.find(result => result.status === "rejected");
  if (failure) throw failure.reason;

  if (rejectedBatches.length) {
    const retryDelays = [30, 60, 120];
    async function waitForRetry(seconds: number) {
      job.retryAt = Date.now() + seconds * 1000;
      try {
        await delay(seconds * 1000);
      } finally {
        delete job.retryAt;
      }
      job.message = "Restoring one batch at a time after iCloud overload";
    }
    await waitForRetry(retryDelays[0]);
    // Drain rejected IDs first. Keep concurrency at one for the rest of this job.
    while (rejectedBatches.length || offset < ids.length) {
      const previouslyRejected = rejectedBatches.shift();
      let batch = previouslyRejected ?? nextBatch();
      let retries = previouslyRejected ? 1 : 0;
      while (batch.length) {
        batch = await send(batch);
        if (!batch.length) break;
        if (retries >= retryDelays.length) {
          throw new RecoveryError("iCloud is still overloaded after three retries.");
        }
        await waitForRetry(retryDelays[retries++]);
      }
    }
  }
  const unconfirmed = ids.length - job.confirmed;
  const count = job.confirmed.toLocaleString("en-US");
  if (!demo && job.confirmed) {
    job.message = "Looking up restored folders";
    const folderStart = performance.now();
    try {
      await resolveRestoredFolders(session, confirmedIds, job);
    } finally {
      job.folderLookupMs = Math.round(performance.now() - folderStart);
    }
  }
  job.state = unconfirmed ? "error" : "done";
  job.message = unconfirmed
    ? `Restored ${count}. Apple did not confirm ${unconfirmed.toLocaleString("en-US")}. Sync to check what is still available.`
    : `Restored ${count} ${job.confirmed === 1 ? "item" : "items"}.`;
  if (job.lastConfirmationMs !== undefined && job.folderLookupMs !== undefined) {
    job.message += ` Last confirmation at ${(job.lastConfirmationMs / 1000).toFixed(1)}s. Folder lookup took ${(job.folderLookupMs / 1000).toFixed(1)}s.`;
  }
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0);
}

function parseSelection(value: unknown): SelectionRequest | null {
  if (typeof value !== "object" || value === null) return null;
  if ("ids" in value && stringList(value.ids) && value.ids.length > 0) return { ids: [...new Set(value.ids)] };
  if ("query" in value && typeof value.query === "string" && "exclude" in value && stringList(value.exclude) &&
      "count" in value && typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count > 0) {
    const mode = "mode" in value ? value.mode : "text";
    if (mode !== "text" && mode !== "regex" && mode !== "exclude") return null;
    const fileTypes = "fileTypes" in value ? value.fileTypes : [];
    if (!Array.isArray(fileTypes) || !fileTypes.every((type) => typeof type === "string")) return null;
    const rules = "rules" in value ? value.rules : undefined;
    if (rules !== undefined && !isSearchRules(rules)) return null;
    const range = parseDeletedRange("deletedFrom" in value ? value.deletedFrom : undefined, "deletedBefore" in value ? value.deletedBefore : undefined);
    if (!range) return null;
    return { ...range, query: normalizeQuery(value.query, mode), mode, rules, fileTypes, exclude: value.exclude, count: value.count };
  }
  return null;
}

export async function POST(request: Request) {
  if (!local(request, true)) return json({ error: "Use the local recovery app to make changes." }, 403);
  if (Number(request.headers.get("content-length")) > maxBodySize) return json({ error: "The selection is too large. Use Select all matches." }, 413);
  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > maxBodySize) return json({ error: "The selection is too large. Use Select all matches." }, 413);
    body = JSON.parse(text);
    if (!body || typeof body !== "object") throw new Error();
  } catch {
    return json({ error: "Invalid recovery request." }, 400);
  }
  const action = body.action;
  cleanFinishedPauseRequest();
  if (action === "connect" && (globalThis.recoveryJob?.state === "running" ||
      globalThis.recoveryJob?.resumeInPlace || globalThis.fileActionFinished || globalThis.refreshFinished)) {
    if (await focusAppleWindow().catch(() => false)) return json({ focused: true });
    return json({ error: "The active job’s iCloud window is unavailable." }, 409);
  }
  if (action === "stop") {
    const target = body.target;
    if (target !== "sync" && target !== "syncCurrent") return json({ error: "Choose a sync to stop." }, 400);
    const job = globalThis.recoveryJob;
    if (job?.state === "running" || job?.resumeInPlace) {
      if (job.action !== target) return json({ error: "The active operation has changed." }, 409);
      if (job.stopRequested) return json({ accepted: true }, 202);
      if (target === "syncCurrent" && job.stopRequested === undefined && !stopExistingDriveScan(job))
        return json({ error: "Could not reach the running Drive scan." }, 409);
      job.stopRequested = true;
      job.state = "running";
      delete job.resumeInPlace;
      job.message = "Stopping sync";
      return json({ accepted: true }, 202);
    }
    const release = lockCatalog();
    if (!release) return json({ error: "Another operation is using the catalog." }, 409);
    try {
      const account = getAccount(currentSession()?.owner);
      if (!account || account.revision !== body.revision ||
          !(target === "syncCurrent" ? driveCheckpointStatus(account.owner) : account.scan))
        return json({ error: "There is no matching paused sync." }, 409);
      discardSyncCheckpoint(account.owner, target);
      if (job?.action === target) markStopped(job);
      return json({ stopped: true });
    } finally {
      release();
    }
  }
  if (action === "resumeDrive") {
    const pending = globalThis.pendingDrivePause;
    if (!pending?.job.resumeInPlace || pending.job.state !== "paused") return json({ error: "No active Drive scan is paused." }, 409);
    pending.job.state = "running";
    pending.job.message = "";
    delete pending.job.pauseRequested;
    delete pending.job.resumeInPlace;
    pending.release();
    return json({ accepted: true }, 202);
  }
  if (action === "pause") {
    const job = globalThis.recoveryJob;
    if (!job || job.stopRequested || (job.action !== "sync" && job.action !== "syncCurrent") || job.state !== "running" ||
        (job.pauseRequested === undefined && (job.action !== "syncCurrent" || !pauseExistingDriveScan(job)))) {
      return json({ error: "There is no file sync available to pause." }, 409);
    }
    job.pauseRequested = true;
    job.message = "Pausing sync";
    return json({ accepted: true }, 202);
  }
  if (action !== "connect" && action !== "sync" && action !== "syncCurrent" && action !== "restore" && action !== "delete" && action !== "refresh" && action !== "clear" && action !== "resolveRestoredFolders" && action !== "resolveRecoverableFolders") return json({ error: "Unknown recovery action." }, 400);
  const session = currentSession();
  const sync = globalThis.recoverySync;
  const duringSync = (action === "restore" || action === "delete") &&
    sync?.job.state === "running" && sync.owner === session?.owner;
  const rowLookup = action === "resolveRestoredFolders" && "itemId" in body;
  if (rowLookup && (typeof body.itemId !== "string" || !body.itemId || body.background !== true)) {
    return json({ error: "Choose a restored file to refresh." }, 400);
  }
  const selectedLookup = action === "resolveRestoredFolders" && "selection" in body;
  if (selectedLookup && (rowLookup || body.background !== true)) return json({ error: "Invalid folder refresh selection." }, 400);
  const duringRestore = (action === "refresh" || rowLookup || selectedLookup) && globalThis.restoring?.job.state === "running" &&
    globalThis.restoring.owner === session?.owner;
  if (globalThis.refreshFinished) return json({ error: "An item refresh is already running." }, 409);
  if (globalThis.fileActionFinished && !duringRestore) return json({ error: "A file action is already running." }, 409);
  if (globalThis.recoveryJob?.resumeInPlace && !duringRestore) return json({ error: "Resume the paused Drive scan before starting another operation." }, 409);
  if (globalThis.recoveryJob?.state === "running" && !duringSync && !duringRestore) return json({ error: "A recovery operation is already running." }, 409);
  if (action !== "connect" && action !== "clear" && !session) return json({ error: "Connect to iCloud and open Restore Files first." }, 409);

  // The sync owns the cross-process lock until its concurrent file action settles.
  const release = duringSync || duringRestore || action === "connect" ? () => {} : lockCatalog();
  if (!release) return json({ error: "Another local recovery window is syncing or restoring files." }, 409);
  let handedOff = false;
  try {
    if (action === "resolveRecoverableFolders") {
      if (!session) return json({ error: "Connect to iCloud first." }, 409);
      const afterId = typeof body.afterId === "string" ? body.afterId : "";
      const size = typeof body.size === "number" && Number.isSafeInteger(body.size)
        ? Math.max(1, Math.min(body.size, foldersPerPass)) : foldersPerPass;
      const input = folderLookupInputs(session.owner);
      const missing = input.missing.filter((id) => id > afterId).sort().slice(0, size);
      const { updated, interrupted } = await resolveRecoverableBatch(session, { known: input.known, missing });
      return json({ checked: missing.length, updated, interrupted, lastId: missing.at(-1) ?? null });
    }
    if (action === "resolveRestoredFolders" && body.background !== true) {
      return json(await resolveRestoredFolders(session!));
    }
    if (action === "clear") {
      const account = getAccount(session?.owner);
      if (!account || !clearCatalog(account.owner, body.revision)) {
        return json({ error: "The catalog changed. Refresh before clearing it." }, 409);
      }
      globalThis.concurrentRefresh = undefined;
      globalThis.recoveryJob = undefined;
      globalThis.concurrentFileJob = undefined;
      return json({ cleared: true });
    }
    const restoredId = rowLookup ? body.itemId as string : undefined;
    if (restoredId && !resolveSelection(session!.owner, { ids: [restoredId] }, "restored").length) {
      return json({ error: "This file is no longer in the Restored tab." }, 409);
    }
    let ids: string[] = [];
    let purgeGroups: ReturnType<typeof purgeTargets> = null;
    if ((action === "restore" || action === "delete" || action === "refresh" || selectedLookup) && session) {
      const account = getAccount(session.owner);
      const selection = parseSelection(body.selection);
      const refreshingIds = duringRestore && selection && "ids" in selection;
      if (!account || (!refreshingIds && account.revision !== body.revision) || (action !== "refresh" && !selectedLookup && !(duringSync && sync.job.action === "sync") && (!account.syncedAt || account.scan))) {
        return json({ error: "The catalog changed. Finish syncing and select items from the current catalog." }, 409);
      }
      if (!selection) return json({ error: "Select at least one item." }, 400);
      if (duringSync && sync.job.action === "sync" && !("ids" in selection)) {
        return json({ error: "Select individual files or a page while the recovery list is updating." }, 409);
      }
      try {
        ids = resolveSelection(session.owner, selection, selectedLookup ? "restored" : "recoverable");
      } catch (error) {
        if (error instanceof InvalidPattern) return json({ error: error.message }, 400);
        throw error;
      }
      const expected = "ids" in selection ? selection.ids.length : selection.count;
      if (ids.length !== expected) return json({ error: "The selection changed. Refresh the catalog and try again." }, 409);
      if (action === "delete") {
        purgeGroups = purgeTargets(session.owner, ids);
        if (!purgeGroups) return json({ error: "Some selected files lack deletion metadata. Sync again before deleting." }, 409);
      }
    }

    const job: Job = { action, state: "running", message: "", processed: 0, total: ids.length, confirmed: 0, pages: 0 };
    if (action === "sync" || action === "syncCurrent") {
      job.pauseRequested = false;
      job.stopRequested = false;
    }
    let finishFileAction: (() => void) | undefined;
    let finishRefresh: (() => void) | undefined;
    if (!duringRestore) globalThis.concurrentRefresh = undefined;
    if (action === "restore" && session) globalThis.restoring = { job, owner: session.owner };
    if (duringRestore) {
      globalThis.concurrentRefresh = job;
      globalThis.refreshFinished = new Promise<void>(resolve => { finishRefresh = resolve; });
    } else if (duringSync) {
      globalThis.concurrentFileJob = job;
      globalThis.fileActionFinished = new Promise<void>(resolve => { finishFileAction = resolve; });
    } else {
      globalThis.concurrentFileJob = undefined;
      globalThis.recoveryJob = job;
      if ((action === "sync" || action === "syncCurrent") && session) {
        globalThis.recoverySync = { job, owner: session.owner };
      }
    }
    after(async () => {
      try {
        if (action === "connect") {
          await openApple();
          job.message = connectionStatus() === "connected" ? "iCloud is ready to sync." : "Finish signing in and open Restore Files in Chrome.";
        } else if (session) {
          if (action === "sync") await syncCatalog(job, session, body.restart === true);
          else if (action === "syncCurrent") {
            const files = await readCurrentFiles(session, (count, folders, discovered) => {
              job.processed = count;
              job.pages = folders;
              recordProgress(job, "drive", folders, discovered);
            }, () => {
              checkStop(job);
              return Boolean(job.pauseRequested);
            }, body.restart === true ? undefined : loadDriveCheckpoint(session.owner));
            checkStop(job);
            if (files === null) {
              job.state = "paused";
              return;
            }
            checkSession(session);
            replaceCurrentFiles(session.owner, files);
            job.message = `Synced ${files.length.toLocaleString("en-US")} current Drive files.`;
          } else if (action === "resolveRestoredFolders") {
            const targets = restoredId ? [restoredId] : selectedLookup ? ids : undefined;
            const { updated, fromSnapshot, interrupted } = await resolveRestoredFolders(session, targets, job, Boolean(targets));
            job.message = targets
              ? `Refreshed folder paths for ${updated.toLocaleString("en-US")} of ${targets.length.toLocaleString("en-US")} selected restored items.`
              : `Updated folder paths for ${updated.toLocaleString("en-US")} restored items.`;
            if (fromSnapshot) job.message += ` Matched ${fromSnapshot.toLocaleString("en-US")} by file ID in the synced Current catalog.`;
            if (interrupted) {
              job.state = "error";
              job.message += " The iCloud folder request was interrupted. Retry the lookup.";
            } else if (targets && updated < targets.length) {
              job.message += " A folder path was unavailable. Sync Current and retry to check for the file at its current location.";
            }
          } else if (action === "refresh") await refreshSelection(job, session, ids);
          else if (action === "restore") await restore(job, session, ids);
          else if (action === "delete" && purgeGroups) {
            for (const [zone, targets] of purgeGroups) {
              for (let start = 0; start < targets.length; start += batchSize) {
                const batch = targets.slice(start, start + batchSize);
                await purgeAppleBatch(session, zone, batch.map((item) => item.documentId));
                markPurged(session.owner, batch.map((item) => item.id));
                job.processed += batch.length;
                job.confirmed += batch.length;
              }
            }
            job.message = `Permanently deleted ${job.confirmed.toLocaleString("en-US")} selected items.`;
          }
        }
        checkStop(job);
        if (job.state === "running") job.state = "done";
      } catch (error) {
        if (job.stopRequested && session && (action === "sync" || action === "syncCurrent")) {
          job.state = "error";
          job.message = "Sync stopped, but the checkpoint could not be cleared.";
          discardSyncCheckpoint(session.owner, action);
          markStopped(job);
          return;
        }
        job.state = "error";
        const reason = error instanceof RecoveryError ? `${error.message} ` : "";
        if (action === "sync") job.message = `${reason}Sync paused. Completed pages are saved in SQLite.`;
        else if (action === "syncCurrent") job.message = `${reason}Drive sync stopped. The previous listing is still available.`;
        else if (action === "resolveRestoredFolders") job.message = `${reason}Restored folder lookup stopped.`;
        else if (action === "refresh") job.message = `${reason}Refresh stopped after ${job.processed} of ${job.total} selected items. Completed updates are saved.`;
        else if (action === "delete") job.message = `${reason}Deletion stopped after ${job.confirmed.toLocaleString("en-US")} confirmed. Sync to check the remaining files.`;
        else if (action === "restore") job.message = `${reason}Restore stopped after ${job.confirmed.toLocaleString("en-US")} confirmed. Sync to check the remaining items.`;
        else job.message = reason.trim() || "Could not open the iCloud sign-in window.";
      } finally {
        if (finishRefresh) {
          globalThis.refreshFinished = undefined;
          finishRefresh();
        }
        if (globalThis.restoring?.job === job) {
          globalThis.restoring = undefined;
          if (globalThis.refreshFinished) await globalThis.refreshFinished;
        }
        if (finishFileAction) {
          globalThis.fileActionFinished = undefined;
          finishFileAction();
        }
        if (globalThis.recoverySync?.job === job) {
          globalThis.recoverySync = undefined;
          if (globalThis.fileActionFinished) await globalThis.fileActionFinished;
        }
        release();
      }
    });
    handedOff = true;
    return json({ accepted: true }, 202);
  } finally {
    if (!handedOff) release();
  }
}

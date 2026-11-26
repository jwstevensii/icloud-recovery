import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type APIResponse, type Browser, type BrowserContext, type Page } from "playwright-core";
import { demo, logResponse, saveDriveCheckpoint, type DriveCheckpoint, type CurrentFile, type FolderRecord, type RecoveryRecord } from "./catalog";

import type { Job } from "../recovery";

const recoveryUrl = "https://www.icloud.com/recovery/";
const tombstones = "/ws/_all_/list/enumerate/tombstones";
const pageSize = 2_000;
const driveFoldersPerRequest = 15;
const driveRequestConcurrency = 2;
export const demoAccount = "demo";

export class RecoveryError extends Error {}

type AppleSession = {
  owner: string;
  context: BrowserContext;
  origin: string;
  params: URLSearchParams;
};

export type Session = AppleSession | { owner: typeof demoAccount };

type BrowserState = {
  browser?: Browser;
  page?: Page;
  session?: AppleSession;
  expired?: boolean;
};

declare global {
  var recoveryBrowser: BrowserState | undefined;
}
const state = globalThis.recoveryBrowser ??= {};

export function currentSession(): Session | undefined {
  return demo ? { owner: demoAccount } : state.session;
}

export function connectionStatus() {
  if (currentSession()) return "connected";
  return state.browser?.isConnected() && !state.expired ? "waiting" : "offline";
}

export async function focusAppleWindow() {
  if (!state.page || state.page.isClosed()) return false;
  await state.page.bringToFront();
  return true;
}

export async function openApple() {
  if (demo) return;
  if (state.browser?.isConnected() && state.page && !state.page.isClosed()) {
    await state.page.bringToFront();
    if (state.expired) {
      state.expired = false;
      try {
        await state.page.goto(recoveryUrl, { waitUntil: "commit", timeout: 25_000 });
      } catch {
        state.expired = true;
        throw new RecoveryError("Could not reload iCloud. Check your connection and try again.");
      }
    }
    return;
  }

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ channel: "chrome", headless: false, chromiumSandbox: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    Object.assign(state, { browser, page, session: undefined, expired: false });
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() !== "GET" || url.protocol !== "https:" || url.port ||
          !/^(?:p\d+-)?docws\.icloud\.com$/.test(url.hostname) || url.pathname !== tombstones) return;
      const dsid = url.searchParams.get("dsid");
      if (!dsid || !url.searchParams.get("clientId")) return;
      const params = new URLSearchParams();
      for (const key of ["clientId", "dsid", "clientBuildNumber", "clientMasteringNumber"]) {
        const value = url.searchParams.get(key);
        if (value) params.set(key, value);
      }
      state.session = { owner: createHash("sha256").update(dsid).digest("hex"), context, origin: url.origin, params };
      state.expired = false;
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && !frame.url().startsWith("https://www.icloud.com/")) {
        state.session = undefined;
      }
    });
    page.on("close", () => { void browser?.close().catch(() => {}); });
    browser.on("disconnected", () => {
      if (state.browser === browser) Object.assign(state, { browser: undefined, page: undefined, session: undefined });
    });
    await page.goto(recoveryUrl, { waitUntil: "commit", timeout: 25_000 });
  } catch {
    await browser?.close().catch(() => {});
    throw new RecoveryError("Could not open iCloud. Check that Google Chrome is installed and iCloud.com is reachable.");
  }
}

export function checkSession(session: Session) {
  if ("context" in session && (state.session?.owner !== session.owner || state.session.context !== session.context)) {
    throw new RecoveryError("The iCloud session changed. Reconnect before continuing.");
  }
}

// A scan already running across a dev-server reload still has the old folder
// loop on its stack. Gate its next Drive read without restarting that loop.
declare global {
  var pendingDrivePause: { job: Job; release: () => void } | undefined;
}

export function pauseExistingDriveScan(job: Job) {
  const session = currentSession();
  if (!session || !("context" in session)) return false;
  const request = session.context.request;
  const original = request.post;
  const post = original.bind(request);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const intercept = async <T>(url: string, options?: Parameters<typeof original>[1]) => {
    if (globalThis.recoveryJob === job && job.state === "running" &&
        new URL(url, session.origin).pathname === "/retrieveItemDetailsInFolders") {
      request.post = original;
      job.state = "paused";
      job.resumeInPlace = true;
      await waiting;
      checkSession(session);
    }
    return post<T>(url, options);
  };
  request.post = intercept;
  globalThis.pendingDrivePause = { job, release() {
    if (request.post === intercept) request.post = original;
    globalThis.pendingDrivePause = undefined;
    resume();
  } };
  return true;
}

// An older, suspended post() still calls its context's fetch() when released.
export function stopExistingDriveScan(job: Job) {
  const session = currentSession();
  if (!session || !("context" in session)) return false;
  const request = session.context.request;
  const original = request.fetch;
  const fetch = original.bind(request);
  const intercept = async <T>(url: Parameters<typeof original>[0], options?: Parameters<typeof original>[1]) => {
    if (globalThis.recoveryJob === job && typeof url === "string" &&
        new URL(url, session.origin).pathname === "/retrieveItemDetailsInFolders") {
      request.fetch = original;
      throw new RecoveryError("Drive sync stopped.");
    }
    return fetch<T>(url, options);
  };
  function cleanup() {
    if (request.fetch === intercept) request.fetch = original;
    if (globalThis.pendingDrivePause?.job === job) globalThis.pendingDrivePause = undefined;
  }
  globalThis.pendingDrivePause?.release();
  request.fetch = intercept;
  globalThis.pendingDrivePause = { job, release: cleanup };
  return true;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function loggedBody(owner: string, method: string, url: URL, response: APIResponse) {
  const bytes = await response.body();
  const id = logResponse(owner, method, url.origin + url.pathname, response.status(), response.headers()["content-type"] ?? null, bytes);
  if (method === "PUT" && url.pathname === "/v1/items") {
    console.info(`iCloud restore response #${id} · HTTP ${response.status()} · ${bytes.length} bytes saved in restore_responses`);
  }
  return bytes;
}

function parseResponse(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new RecoveryError("iCloud returned a response the app could not read.");
  }
}

async function appleRequest(session: AppleSession, path: string, method: "GET" | "PUT" | "POST", extra: Record<string, string>, body?: object) {
  for (let attempt = 0; ; attempt++) {
    checkSession(session);
    const current = state.session!;
    const url = new URL(path, current.origin);
    url.search = current.params.toString();
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);

    let response;
    try {
      response = await current.context.request.fetch(url.href, {
        method,
        headers: { Accept: "*/*", Origin: "https://www.icloud.com", Referer: recoveryUrl, "Content-Type": "text/plain" },
        data: body && JSON.stringify(body),
        timeout: 60_000,
        maxRedirects: 0,
      });
    } catch {
      checkSession(session);
      if (method === "GET" && attempt < 3) {
        await delay(1_000 * 2 ** attempt);
        continue;
      }
      throw new RecoveryError("The request to iCloud timed out or the connection was interrupted.");
    }

    let retryIn = 0;
    try {
      const bytes = await loggedBody(current.owner, method, url, response);
      const code = response.status();
      if ([401, 403, 421].includes(code) || (code >= 300 && code < 400)) {
        if (state.session === current) {
          state.session = undefined;
          state.expired = true;
        }
        throw new RecoveryError("The Apple session expired. Connect to iCloud and open Restore Files again.");
      }
      if (response.ok()) {
        if (method === "POST" && !bytes.length) return {};
        return object(parseResponse(bytes));
      }
      if (method === "GET" && attempt < 3 && (code === 400 || code === 429 || code >= 500)) {
        const retryAfter = response.headers()["retry-after"];
        const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 0;
        retryIn = Math.max(1_000 * 2 ** attempt, Math.min(seconds, 30) * 1_000);
      } else {
        throw new RecoveryError(`iCloud returned HTTP ${code}.`);
      }
    } finally {
      await response.dispose().catch(() => {});
    }
    await delay(retryIn);
  }
}

function firstText(...values: unknown[]) {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0) ?? "";
}

function parseDate(value: unknown) {
  const raw = typeof value === "string" && /^\d{10,13}$/.test(value) ? Number(value) : value;
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  const date = new Date(typeof raw === "number" && Math.abs(raw) < 1e11 ? raw * 1_000 : raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeDocument(value: unknown): RecoveryRecord {
  const document = object(value);
  const id = firstText(document.item_id, document.itemId);
  if (!id) throw new RecoveryError("iCloud returned an item without a recovery ID.");
  const rawPath = document.path ?? document.original_path ?? document.parent_path ?? document.originalPath ?? document.parentPath ?? document.restorePath;
  const path = Array.isArray(rawPath) ? rawPath.filter((part) => typeof part === "string").join(" / ") : firstText(rawPath);
  const name = firstText(document.filename, document.fileName, document.file_name, document.name, document.document_name, document.display_name);
  const extension = firstText(document.extension, document.file_extension).replace(/^\./, "");
  const filename = name && extension && !name.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
    ? `${name}.${extension}` : name;
  const rawBytes = document.size ?? document.file_size ?? document.fileSize;
  const bytes = typeof rawBytes === "string" && /^\d+$/.test(rawBytes) ? Number(rawBytes) : rawBytes;
  const deletedAt = parseDate(document.deleted_at ?? document.deletedAt ?? document.date_deleted ?? document.dateDeleted ?? document.deleted_date ?? document.trash_date ?? document.deleted)
    ?? parseDate(document.dateChanged);
  const driveId = firstText(document.drivewsid);

  const result = {
    id,
    tombstone: document,
    name: filename || path.split("/").filter((part) => part.trim()).at(-1)?.trim() || id,
    path,
    deletedAt,
    bytes: typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
    restoredAt: null, purgedAt: null, restoreConfirmed: 0,
    parentId: firstText(document.parentId, document.parent_id),
    folderId: name && /^(FOLDER|APP_LIBRARY)::/.test(driveId) ? driveId : "",
  };

  return result;
}

const demoNames = [
  ["Design", "Brand guidelines.pdf"], ["Finance", "Expense report.xlsx"], ["Work", "Meeting notes.md"],
  ["Photos", "Lake trip.jpg"], ["Archives", "Project backup.zip"], ["Documents", "Research brief.docx"],
  ["Work", "Quarterly roadmap.pptx"], ["Photos", "Studio portraits.png"],
];

function demoPage(cursor: string | null, recovered: Set<string>) {
  const start = Number(cursor ?? 0);
  const end = Math.min(start + pageSize, 52_480);
  const files: RecoveryRecord[] = [];
  const now = Date.now();
  for (let index = start; index < end; index++) {
    const id = `demo-${index + 1}`;
    if (recovered.has(id)) continue;
    const [folder, name] = demoNames[index % demoNames.length];
    files.push({
      id, name: `${name.slice(0, name.lastIndexOf("."))} ${String(index + 1).padStart(5, "0")}${name.slice(name.lastIndexOf("."))}`,
      path: `iCloud Drive / ${folder}`, deletedAt: new Date(now - index * 47_000).toISOString(),
      bytes: (index * 67_543) % 23_000_000 + 1_024, restoredAt: null, purgedAt: null, restoreConfirmed: 0,
    });
  }
  return { files, cursor: end === 52_480 ? null : String(end) };
}

export async function readApplePage(session: Session, cursor: string | null, recovered: Set<string>) {
  if (!("context" in session)) {
    await delay(80);
    return demoPage(cursor, recovered);
  }
  const extra: Record<string, string> = { limit: String(pageSize), unified_format: "true" };
  if (cursor) extra.nextPage = cursor;
  const result = await appleRequest(session, tombstones, "GET", extra);
  const complete = ["COMPLETE", "NO_MORE_AVAILABLE", "CONSISTENT"].includes(String(result.status));
  if (result.status && !complete && !["OK", "SUCCESS", "MORE_AVAILABLE"].includes(String(result.status))) {
    const status = typeof result.status === "string" && /^[A-Z0-9_ -]{1,64}$/i.test(result.status) ? result.status : "(unrecognized)";
    throw new RecoveryError(`iCloud returned file list status ${status}.`);
  }
  const documents = complete && result.documents === undefined ? [] : result.documents;
  if (!Array.isArray(documents)) {
    const fields = Object.keys(result).filter((key) => /^[a-zA-Z_]{1,40}$/.test(key)).slice(0, 10);
    throw new RecoveryError(`iCloud omitted the documents list (response fields: ${fields.join(", ") || "none"}).`);
  }
  const marker = result.continuationMarker;
  if ((marker != null && typeof marker !== "string") || (result.status === "MORE_AVAILABLE" && !marker)) {
    throw new RecoveryError("iCloud omitted a valid pagination cursor.");
  }
  return {
    files: documents.map(normalizeDocument),
    cursor: complete ? null : marker || null,
  };
}

export async function restoreAppleBatch(session: Session, ids: string[]) {
  return (await restoreAppleBatchResult(session, ids)).confirmed;
}

export async function restoreAppleBatchResult(session: Session, ids: string[]) {
  if (!("context" in session)) {
    await delay(100);
    return { confirmed: ids, overloaded: [] };
  }
  const result = await appleRequest(session, "/v1/items", "PUT", {}, {
    drive_item_update_request: { is_recover: "true" },
    item_ids: ids,
  });
  const entries = result.drive_items_with_status;
  if (!Array.isArray(entries)) return { confirmed: [], overloaded: [] };
  const requested = new Set(ids);
  const confirmed = new Set<string>();
  const overloaded = new Set<string>();
  for (const value of entries) {
    const item = object(value);
    const success = item.status_code == null ? item.status_message === "OK" : String(item.status_code) === "200";
    const rejected = String(item.status_code) === "503" && String(item.status_message).includes("SERVER_OVERLOADED");
    if (!success && !rejected) continue;
    const target = success ? confirmed : overloaded;
    const grouped = object(item.drive_items).drive_item;
    if (Array.isArray(grouped)) {
      for (const file of grouped) {
        const id = firstText(object(file).item_id);
        if (requested.has(id)) target.add(id);
      }
    } else {
      const id = firstText(item.item_id, item.itemId, object(item.drive_item).item_id, object(item.document).item_id,
        success && ids.length === 1 && entries.length === 1 ? ids[0] : undefined);
      if (requested.has(id)) target.add(id);
    }
  }
  return { confirmed: [...confirmed], overloaded: [...overloaded].filter(id => !confirmed.has(id)) };
}

export async function purgeAppleBatch(session: Session, zone: string, documentIds: string[]) {
  if (!("context" in session)) return;
  const result = await appleRequest(session, `/ws/${encodeURIComponent(zone)}/update/purgeTombstones`,
    "POST", {}, { documentIds });
  if (result.errorCode || result.errorReason || (result.status && !["OK", "SUCCESS", "200"].includes(String(result.status)))) {
    throw new RecoveryError("Apple did not confirm the deletion batch. Sync to check the remaining files.");
  }
}

async function fetchFolderDetails(session: AppleSession, ids: string[], includeHierarchy: boolean): Promise<unknown[]> {
  checkSession(session);
  const current = state.session!;
  const url = new URL("/retrieveItemDetailsInFolders", current.origin.replace(/^(https:\/\/(?:p\d+-)?)docws\./, "$1drivews."));
  url.search = current.params.toString();
  const response = await current.context.request.post(url.href, {
    headers: { Origin: "https://www.icloud.com", Referer: recoveryUrl, "Content-Type": "text/plain" },
    data: JSON.stringify(ids.map((drivewsid) => ({ drivewsid, partialData: false, includeHierarchy }))),
    timeout: 60_000,
    maxRedirects: 0,
  });
  try {
    const bytes = await loggedBody(current.owner, "POST", url, response);
    if (!response.ok()) throw new RecoveryError(`iCloud folder lookup returned HTTP ${response.status()}.`);
    const result = parseResponse(bytes);
    if (!Array.isArray(result)) throw new RecoveryError("iCloud returned an unfamiliar folder list.");
    return result;
  } finally {
    await response.dispose().catch(() => {});
  }
}

async function fetchDriveFolders(session: AppleSession, ids: string[]): Promise<FolderRecord[]> {
  const result = await fetchFolderDetails(session, ids, true);
  const requested = new Set(ids);
  const folders: FolderRecord[] = [];
  for (const value of result) {
    const folder = object(value);
    const id = firstText(folder.drivewsid);
    const name = firstText(folder.name);
    const parentId = firstText(folder.parentId);
    if (folder.status !== "OK" || !requested.has(id) || !name || !parentId) continue;
    folders.push({ id, name, parentId });
    // Apple lists ancestors from the Drive root through the immediate parent.
    if (Array.isArray(folder.hierarchy)) {
      const ancestors = folder.hierarchy.map(object);
      if (ancestors.at(-1)?.drivewsid !== parentId) continue;
      for (let index = 1; index < ancestors.length; index++) {
        const ancestor = ancestors[index];
        const id = firstText(ancestor.drivewsid);
        const name = firstText(ancestor.name);
        const parentId = firstText(ancestors[index - 1].drivewsid);
        if (id && name && parentId) folders.push({ id, name, parentId });
      }
    }
  }
  return folders;
}


export async function readDriveFolders(session: Session, ids: string[]) {
  if (!("context" in session)) return [];
  try {
    return await fetchDriveFolders(session, ids);
  } catch {
    checkSession(session);
    await delay(1_000);
    return fetchDriveFolders(session, ids);
  }
}

export async function readCurrentFiles(session: Session, progress: (files: number, folders: number, discoveredFolders: number) => void,
  shouldPause: () => boolean, checkpoint?: DriveCheckpoint) {
  const root = "FOLDER::com.apple.CloudDocs::root";
  const paths = new Map<string, string>(checkpoint?.paths ?? [[root, "iCloud Drive"]]);
  const queue = [...paths.keys()];
  const files = new Map<string, CurrentFile>(checkpoint?.files.map(file => [file.id, file]));
  let start = checkpoint?.processedFolders ?? 0;
  progress(files.size, start, queue.length);
  while (start < queue.length) {
    if (shouldPause()) {
      checkSession(session);
      saveDriveCheckpoint(session.owner, { paths: [...paths], files: [...files.values()], processedFolders: start });
      return null;
    }
    // Only advance the checkpoint past a contiguous group of validated folders.
    const batch = queue.slice(start, start + driveFoldersPerRequest * driveRequestConcurrency);
    const pending = new Set(batch);
    const requests: Promise<unknown[]>[] = [];
    for (let i = 0; i < batch.length; i += driveFoldersPerRequest) {
      const ids = batch.slice(i, i + driveFoldersPerRequest);
      requests.push("context" in session ? fetchFolderDetails(session, ids, false) : Promise.resolve([{
        drivewsid: root, status: "OK", items: [{ drivewsid: "demo-current", type: "FILE", name: "Drive overview", extension: "txt", size: 128 }],
      }]));
    }
    const settled = await Promise.allSettled(requests);
    const folders = settled.flatMap(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    for (const value of folders) {
      const folder = object(value);
      const id = firstText(folder.drivewsid);
      if (!pending.delete(id) || folder.status !== "OK" || !Array.isArray(folder.items) ||
          folder.hasMoreResults === true || Number(folder.numberOfItems) > folder.items.length) {
        throw new RecoveryError("iCloud returned an incomplete Drive folder listing.");
      }
      const path = paths.get(id)!;
      for (const entry of folder.items) {
        const item = object(entry);
        const child = firstText(item.drivewsid);
        const base = firstText(item.name);
        if (!child || !base) throw new RecoveryError("iCloud returned an unidentified Drive item.");
        const ext = firstText(item.extension).replace(/^\./, "");
        const name = ext && !base.toLowerCase().endsWith("." + ext.toLowerCase()) ? base + "." + ext : base;
        if (item.type === "FOLDER" || item.type === "APP_LIBRARY") {
          if (!paths.has(child)) {
            paths.set(child, path + " / " + name);
            queue.push(child);
          }
        } else {
          const bytes = item.size == null ? null : Number(item.size);
          files.set(child, { id: child, name, path, bytes: bytes !== null && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
            modifiedAt: parseDate(item.dateModified) });
        }
      }
    }
    if (pending.size) throw new RecoveryError("iCloud omitted a requested Drive folder.");
    start += batch.length;
    progress(files.size, start, queue.length);
  }
  return [...files.values()];
}

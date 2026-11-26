import { RE2JS } from "re2js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { extname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeletedRange, CatalogView, RecoveryFile, SelectionRequest, SearchMode, SearchRule, Sort, View } from "../recovery";

export const demo = process.env.RECOVERY_DEMO === "1";
const directory = resolve(/* turbopackIgnore: true */ process.env.RECOVERY_DATA_DIR || ".recovery");
const filename = demo ? "demo" : "catalog";

export type Account = {
  owner: string;
  revision: string;
  scan: string | null;
  cursor: string | null;
  pages: number;
  fetched: number;
  syncedAt: string | null;
};

export type RecoveryRecord = RecoveryFile & {
  tombstone?: Record<string, unknown>;
  parentId?: string;
  folderId?: string;
};

export type CurrentFile = Pick<RecoveryFile, "id" | "name" | "path" | "bytes"> & { modifiedAt: string | null };

export type DriveCheckpoint = { paths: [string, string][]; files: CurrentFile[]; processedFolders: number };

export type FolderRecord = { id: string; name: string; parentId: string };

declare global {
  var recoveryDatabase: DatabaseSync | undefined;
}

let locationSchema: DatabaseSync | undefined;

function locations(db: DatabaseSync) {
  if (locationSchema === db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_locations (
      owner TEXT NOT NULL, id TEXT NOT NULL, parentId TEXT NOT NULL, folderId TEXT NOT NULL,
      PRIMARY KEY(owner, id), FOREIGN KEY(owner, id) REFERENCES recovery_files(owner, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS recovery_by_parent ON recovery_locations(owner, parentId);
    CREATE TABLE IF NOT EXISTS recovery_tombstones (
      owner TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL CHECK(json_valid(document)),
      PRIMARY KEY(owner, id), FOREIGN KEY(owner, id) REFERENCES recovery_files(owner, id) ON DELETE CASCADE
    );
  `);
  db.exec(`UPDATE recovery_files AS f
    SET deletedAt = strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(t.document, '$.dateChanged'))
    FROM recovery_tombstones AS t
    WHERE f.owner = t.owner AND f.id = t.id AND f.deletedAt IS NULL
      AND json_type(t.document, '$.dateChanged') = 'text'
      AND julianday(json_extract(t.document, '$.dateChanged')) IS NOT NULL`);
  locationSchema = db;
}

let responseSchema: DatabaseSync | undefined;

function database() {
  const db = globalThis.recoveryDatabase ?? openDatabase();
  if (responseSchema !== db) {
    db.exec(`CREATE TABLE IF NOT EXISTS current_files (
      owner TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER, modifiedAt TEXT,
      PRIMARY KEY(owner, id)
    );
    CREATE TABLE IF NOT EXISTS restored_folder_paths (
      owner TEXT NOT NULL, parentId TEXT NOT NULL, path TEXT NOT NULL, checkedAt INTEGER NOT NULL,
      PRIMARY KEY(owner, parentId)
    );
    CREATE TABLE IF NOT EXISTS current_scan_checkpoints (
      owner TEXT PRIMARY KEY, folders INTEGER NOT NULL, files INTEGER NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS current_snapshots (owner TEXT PRIMARY KEY, syncedAt TEXT NOT NULL, count INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS icloud_responses (
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL, receivedAt TEXT NOT NULL, method TEXT NOT NULL,
      endpoint TEXT NOT NULL, status INTEGER NOT NULL, contentType TEXT, body BLOB NOT NULL
    );
    CREATE VIEW IF NOT EXISTS restore_responses AS
      SELECT id, owner, receivedAt, status, contentType, CAST(body AS TEXT) AS body
      FROM icloud_responses WHERE method = 'PUT' AND endpoint LIKE '%/v1/items'`);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('recovery_files') WHERE name = 'restoreConfirmed'").get()) {
        db.exec(`ALTER TABLE recovery_files ADD COLUMN restoreConfirmed INTEGER NOT NULL DEFAULT 0 CHECK (restoreConfirmed IN (0, 1));
          UPDATE recovery_files SET restoreConfirmed = 1 WHERE restoredAt IS NOT NULL;`);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('recovery_files') WHERE name = 'purgedAt'").get()) {
        db.exec(`ALTER TABLE recovery_files ADD COLUMN purgedAt TEXT;
          CREATE INDEX deleted_by_date ON recovery_files(owner, purgedAt DESC, id) WHERE purgedAt IS NOT NULL`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (demo) db.exec("CREATE TABLE IF NOT EXISTS demo_deleted (owner TEXT, id TEXT, PRIMARY KEY(owner, id))");
    db.function("file_extension", { deterministic: true }, (name) => extname(String(name)).slice(1).toLowerCase());
    responseSchema = db;
  }
  return db;
}

export function logResponse(owner: string, method: string, endpoint: string, status: number, contentType: string | null, body: Buffer) {
  return database().prepare(`INSERT INTO icloud_responses(owner, receivedAt, method, endpoint, status, contentType, body)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(owner, new Date().toISOString(), method, endpoint, status, contentType, body).lastInsertRowid;
}

function openDatabase() {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(directory, `${filename}.sqlite`));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS accounts (
      owner TEXT PRIMARY KEY, revision TEXT NOT NULL, scan TEXT, cursor TEXT,
      pages INTEGER NOT NULL DEFAULT 0, fetched INTEGER NOT NULL DEFAULT 0,
      syncedAt TEXT, usedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recovery_files (
      owner TEXT NOT NULL REFERENCES accounts(owner), id TEXT NOT NULL, name TEXT NOT NULL,
      path TEXT NOT NULL, deletedAt TEXT, bytes INTEGER, scan TEXT, restoredAt TEXT,
      UNIQUE(owner, id)
    );
    CREATE INDEX IF NOT EXISTS recoverable_by_date ON recovery_files(owner, (deletedAt IS NULL), deletedAt DESC, id) WHERE restoredAt IS NULL;
    CREATE INDEX IF NOT EXISTS restored_by_date ON recovery_files(owner, restoredAt DESC, id) WHERE restoredAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS files_by_scan ON recovery_files(owner, scan);
    CREATE TABLE IF NOT EXISTS scan_cursors (
      owner TEXT NOT NULL REFERENCES accounts(owner), cursor TEXT NOT NULL, PRIMARY KEY(owner, cursor)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS file_search USING fts5(name, path, content='recovery_files', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS files_insert AFTER INSERT ON recovery_files BEGIN
      INSERT INTO file_search(rowid, name, path) VALUES (new.rowid, new.name, new.path);
    END;
    CREATE TRIGGER IF NOT EXISTS files_delete AFTER DELETE ON recovery_files BEGIN
      INSERT INTO file_search(file_search, rowid, name, path) VALUES ('delete', old.rowid, old.name, old.path);
    END;
    CREATE TRIGGER IF NOT EXISTS files_update AFTER UPDATE OF name, path ON recovery_files
    WHEN old.name <> new.name OR old.path <> new.path BEGIN
      INSERT INTO file_search(file_search, rowid, name, path) VALUES ('delete', old.rowid, old.name, old.path);
      INSERT INTO file_search(rowid, name, path) VALUES (new.rowid, new.name, new.path);
    END;
  `);
  globalThis.recoveryDatabase = db;
  return db;
}

function transaction<T>(work: (db: DatabaseSync) => T) {
  const db = database();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// A separate SQLite write lock serializes remote jobs across local server processes.
export function lockCatalog() {
  database();
  const lock = new DatabaseSync(resolve(directory, `${filename}.lock.sqlite`));
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    if (typeof error === "object" && error !== null && "errcode" in error && error.errcode === 5) return null;
    throw error;
  }
  return () => lock.close();
}

export function getAccount(owner?: string) {
  const db = database();
  return (owner === undefined
    ? db.prepare("SELECT * FROM accounts ORDER BY usedAt DESC LIMIT 1").get()
    : db.prepare("SELECT * FROM accounts WHERE owner = ?").get(owner)) as Account | undefined;
}

export function driveCheckpointStatus(owner: string) {
  return database().prepare("SELECT folders, files FROM current_scan_checkpoints WHERE owner = ?").get(owner) as
    { folders: number; files: number } | undefined;
}

export function loadDriveCheckpoint(owner: string): DriveCheckpoint | undefined {
  const row = database().prepare("SELECT payload FROM current_scan_checkpoints WHERE owner = ?").get(owner);
  return row ? JSON.parse(String(row.payload)) : undefined;
}

export function saveDriveCheckpoint(owner: string, checkpoint: DriveCheckpoint) {
  transaction((db) => {
    db.prepare(`INSERT INTO accounts(owner, revision, usedAt) VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET usedAt = excluded.usedAt, revision = excluded.revision`)
      .run(owner, randomUUID(), new Date().toISOString());
    db.prepare("INSERT OR REPLACE INTO current_scan_checkpoints(owner, folders, files, payload) VALUES (?, ?, ?, ?)")
      .run(owner, checkpoint.processedFolders, checkpoint.files.length, JSON.stringify(checkpoint));
  });
}

export function replaceCurrentFiles(owner: string, files: CurrentFile[]) {
  transaction((db) => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO accounts(owner, revision, usedAt) VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET usedAt = excluded.usedAt, revision = excluded.revision`).run(owner, randomUUID(), now);
    db.prepare("DELETE FROM current_scan_checkpoints WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM current_files WHERE owner = ?").run(owner);
    const insert = db.prepare("INSERT INTO current_files(owner,id,name,path,bytes,modifiedAt) VALUES (?,?,?,?,?,?)");
    for (const file of files) insert.run(owner, file.id, file.name, file.path, file.bytes, file.modifiedAt);
    db.prepare("INSERT OR REPLACE INTO current_snapshots(owner,syncedAt,count) VALUES (?,?,?)").run(owner, now, files.length);
  });
}

export function clearCatalog(owner: string, revision: unknown) {
  return transaction((db) => {
    if (getAccount(owner)?.revision !== revision || typeof revision !== "string") return false;
    db.prepare("DELETE FROM current_scan_checkpoints WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM restored_folder_paths WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM current_files WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM current_snapshots WHERE owner = ?").run(owner);
    if (demo) db.prepare("DELETE FROM demo_deleted WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM icloud_responses WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM recovery_files WHERE owner = ?").run(owner);
    db.prepare("DELETE FROM scan_cursors WHERE owner = ?").run(owner);
    db.prepare(`UPDATE accounts SET revision = ?, scan = NULL, cursor = NULL,
      pages = 0, fetched = 0, syncedAt = NULL WHERE owner = ?`).run(randomUUID(), owner);
    return true;
  });
}

export function discardSyncCheckpoint(owner: string, action: "sync" | "syncCurrent") {
  transaction((db) => {
    if (action === "syncCurrent") {
      db.prepare("DELETE FROM current_scan_checkpoints WHERE owner = ?").run(owner);
    } else if (getAccount(owner)?.scan) {
      db.prepare("DELETE FROM scan_cursors WHERE owner = ?").run(owner);
      db.prepare(`UPDATE accounts SET revision = ?, scan = NULL, cursor = NULL, pages = 0,
        fetched = 0, syncedAt = NULL WHERE owner = ?`).run(randomUUID(), owner);
    }
  });
}

export function recoverableCount(owner: string) {
  return Number(database().prepare("SELECT count(*) AS n FROM recovery_files WHERE owner = ? AND restoredAt IS NULL AND purgedAt IS NULL").get(owner)!.n);
}

export function beginScan(owner: string, restart: boolean) {
  return transaction((db) => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO accounts(owner, revision, usedAt) VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET usedAt = excluded.usedAt`).run(owner, randomUUID(), now);
    const current = getAccount(owner)!;
    if (current.scan && !restart) return current;
    db.prepare("DELETE FROM scan_cursors WHERE owner = ?").run(owner);
    db.prepare("UPDATE accounts SET scan = ?, cursor = NULL, pages = 0, fetched = 0 WHERE owner = ?").run(randomUUID(), owner);
    return getAccount(owner)!;
  });
}

function storeRecords(db: DatabaseSync, account: Account, files: RecoveryRecord[], refresh: boolean) {
  const previousPath = demo ? null : db.prepare(`SELECT f.path FROM recovery_files f
    JOIN recovery_locations l USING(owner, id)
    WHERE f.owner = ? AND f.id = ? AND l.parentId = ? AND f.path <> ''`);
  const insert = db.prepare(`
    INSERT INTO recovery_files(owner, id, name, path, deletedAt, bytes, scan) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner, id) DO UPDATE SET name = excluded.name, path = excluded.path,
      deletedAt = excluded.deletedAt, bytes = excluded.bytes
      ${refresh ? "" : ", scan = excluded.scan, restoredAt = NULL, restoreConfirmed = 0"}
    WHERE recovery_files.purgedAt IS NULL
      AND (recovery_files.restoredAt IS NULL OR recovery_files.scan IS NOT excluded.scan)
  `);
  for (const file of files) {
    let path = file.path;
    if (!path && file.parentId && previousPath) {
      path = String(previousPath.get(account.owner, file.id, file.parentId)?.path ?? "");
    }
    insert.run(account.owner, file.id, file.name, path, file.deletedAt, file.bytes, account.scan);
  }
  if (!demo) {
    saveLocations(db, account.owner, files);
    const save = db.prepare(`INSERT INTO recovery_tombstones(owner, id, document) VALUES (?, ?, ?)
      ON CONFLICT(owner, id) DO UPDATE SET document = excluded.document`);
    for (const file of files) {
      if (file.tombstone) save.run(account.owner, file.id, JSON.stringify(file.tombstone));
    }
  }
}

export function saveRefreshedFiles(owner: string, files: RecoveryRecord[]) {
  if (!demo) locations(database());
  return transaction((db) => {
    const account = getAccount(owner);
    if (!account) throw new Error("Catalog unavailable");
    const recoverable = new Set(resolveSelection(owner, { ids: files.map(file => file.id) }));
    const remaining = files.filter(file => recoverable.has(file.id));
    if (!remaining.length) return 0;
    storeRecords(db, account, remaining, true);
    db.prepare("UPDATE accounts SET revision = ? WHERE owner = ?").run(randomUUID(), owner);
    return remaining.length;
  });
}

export function savePage(account: Account, files: RecoveryRecord[], cursor: string | null) {
  if (!demo) locations(database());
  return transaction((db) => {
    if (cursor) {
      const record = db.prepare("INSERT OR IGNORE INTO scan_cursors VALUES (?, ?)").run(account.owner, cursor);
      if (!record.changes) throw new Error("Repeated recovery cursor");
    }
    storeRecords(db, account, files, false);
    const count = db.prepare("SELECT count(*) AS n FROM recovery_files WHERE owner = ? AND scan = ?")
      .get(account.owner, account.scan)!.n as number;
    if (cursor) {
      db.prepare("UPDATE accounts SET cursor = ?, pages = pages + 1, fetched = ? WHERE owner = ?")
        .run(cursor, count, account.owner);
    } else {
      db.prepare("DELETE FROM recovery_files WHERE owner = ? AND restoredAt IS NULL AND purgedAt IS NULL AND scan IS NOT ?")
        .run(account.owner, account.scan);
      db.prepare("DELETE FROM scan_cursors WHERE owner = ?").run(account.owner);
      db.prepare(`UPDATE accounts SET scan = NULL, cursor = NULL, pages = pages + 1,
        fetched = ?, syncedAt = ?, revision = ? WHERE owner = ?`)
        .run(count, new Date().toISOString(), randomUUID(), account.owner);
    }
    return getAccount(account.owner)!;
  });
}

function saveLocations(db: DatabaseSync, owner: string, files: RecoveryRecord[]) {
  const save = db.prepare(`INSERT INTO recovery_locations(owner, id, parentId, folderId)
    VALUES (?, ?, ?, ?) ON CONFLICT(owner, id) DO UPDATE SET parentId = excluded.parentId, folderId = excluded.folderId`);
  const remove = db.prepare("DELETE FROM recovery_locations WHERE owner = ? AND id = ?");
  for (const file of files) {
    if (file.parentId || file.folderId) save.run(owner, file.id, file.parentId ?? "", file.folderId ?? "");
    else remove.run(owner, file.id);
  }
}

export function folderLookupInputs(owner: string) {
  const db = database();
  locations(db);
  const known = db.prepare(`SELECT l.folderId AS id, f.name, l.parentId FROM recovery_locations l
    JOIN recovery_files f ON f.owner = l.owner AND f.id = l.id
    WHERE l.owner = ? AND l.folderId <> '' AND f.restoredAt IS NULL AND f.purgedAt IS NULL`).all(owner) as FolderRecord[];
  const missing = db.prepare(`SELECT DISTINCT l.parentId FROM recovery_locations l
    JOIN recovery_files f ON f.owner = l.owner AND f.id = l.id
    WHERE l.owner = ? AND l.parentId <> '' AND f.path = '' AND f.purgedAt IS NULL AND f.restoredAt IS NULL`).all(owner) as { parentId: string }[];
  return { known, missing: missing.map(({ parentId }) => parentId) };
}

export function restoredFolderInputs(owner: string, ids?: string[], refreshExisting = false) {
  const db = database();
  locations(db);
  // Drive scoped lookups from the selected IDs, even with a large restored catalog.
  const source = ids ? "json_each(?) AS selected CROSS JOIN recovery_files f" : "recovery_files f";
  const rows = db.prepare(`SELECT DISTINCT l.parentId, c.parentId AS cachedId FROM ${source}
    JOIN recovery_locations l ON l.owner = f.owner AND l.id = f.id
    LEFT JOIN restored_folder_paths c ON c.owner = l.owner AND c.parentId = l.parentId
      AND c.checkedAt >= unixepoch() - 86400
    WHERE f.owner = ? AND f.restoredAt IS NOT NULL AND f.purgedAt IS NULL
      ${refreshExisting && ids?.length ? "" : "AND f.path = ''"} AND l.parentId <> '' ${ids ? "AND f.id = selected.value" : ""}`)
    .all(...(ids ? [JSON.stringify(ids)] : []), owner);
  const cached: string[] = [];
  const missing: string[] = [];
  for (const row of rows) {
    if (!refreshExisting && typeof row.cachedId === "string") cached.push(row.cachedId);
    else missing.push(String(row.parentId));
  }
  return { cached, missing };
}

// Older restore workers logged their folder responses but did not publish phase progress.
export function lastRestoreResponse(owner: string) {
  return database().prepare(`SELECT id, receivedAt FROM icloud_responses WHERE owner = ?
    AND method = 'PUT' AND endpoint LIKE '%/v1/items' ORDER BY id DESC LIMIT 1`).get(owner) as
    { id: number; receivedAt: string } | undefined;
}

export function folderResponsesSince(owner: string, afterId: number) {
  return database().prepare(`SELECT r.id, r.receivedAt, CASE WHEN item.type = 'object' THEN json_extract(item.value, '$.drivewsid') END AS folderId
    FROM icloud_responses r LEFT JOIN json_each(CASE WHEN json_valid(CAST(r.body AS TEXT)) THEN CAST(r.body AS TEXT) ELSE '[]' END) item
    WHERE r.id > ? AND r.owner = ? AND r.status = 200 AND r.endpoint LIKE '%/retrieveItemDetailsInFolders'
    ORDER BY r.id`).all(afterId, owner) as { id: number; receivedAt: string; folderId: string | null }[];
}

export function saveRestoredPaths(owner: string, cached: string[], fresh: Map<string, string>, ids?: string[], refreshExisting = false) {
  return transaction(db => {
    const save = db.prepare(`INSERT INTO restored_folder_paths(owner,parentId,path,checkedAt) VALUES (?,?,?,unixepoch())
      ON CONFLICT(owner,parentId) DO UPDATE SET path = excluded.path, checkedAt = excluded.checkedAt`);
    for (const [parent, path] of fresh) save.run(owner, parent, path);
    const scope = ids ? "AND f.id IN (SELECT value FROM json_each(?))" : "";
    const result = db.prepare(`UPDATE recovery_files AS f SET path = c.path
      FROM recovery_locations l JOIN restored_folder_paths c ON c.owner = l.owner AND c.parentId = l.parentId
      WHERE f.owner = ? AND l.owner = f.owner AND l.id = f.id ${refreshExisting && ids?.length ? "" : "AND f.path = ''"}
        AND f.restoredAt IS NOT NULL AND f.purgedAt IS NULL
        AND l.parentId IN (SELECT value FROM json_each(?)) ${scope}`)
      .run(owner, JSON.stringify([...cached, ...fresh.keys()]), ...(ids ? [JSON.stringify(ids)] : []));
    // A restored file can still be in the Drive snapshot after its recorded parent becomes invalid.
    const snapshot = db.prepare(`UPDATE recovery_files AS f SET path = c.path
      FROM recovery_tombstones t JOIN current_files c
        ON c.owner = t.owner AND c.id = json_extract(t.document, '$.drivewsid')
      WHERE f.owner = ? AND t.owner = f.owner AND t.id = f.id AND c.path <> ''
        AND f.restoredAt IS NOT NULL AND f.purgedAt IS NULL ${scope}
        ${refreshExisting && ids?.length ? `AND NOT EXISTS (SELECT 1 FROM recovery_locations l
          WHERE l.owner = f.owner AND l.id = f.id AND l.parentId IN (SELECT value FROM json_each(?)))` : "AND f.path = ''"}`)
      .run(owner, ...(ids ? [JSON.stringify(ids)] : []),
        ...(refreshExisting && ids?.length ? [JSON.stringify([...cached, ...fresh.keys()])] : []));
    const fromSnapshot = Number(snapshot.changes);
    const updated = Number(result.changes) + fromSnapshot;
    if (updated) db.prepare("UPDATE accounts SET revision = ? WHERE owner = ?").run(randomUUID(), owner);
    return { updated, fromSnapshot };
  });
}

export function storeFolderPaths(owner: string, paths: Map<string, string>) {
  return transaction((db) => {
    const update = db.prepare(`UPDATE recovery_files SET path = ? WHERE owner = ? AND path = '' AND purgedAt IS NULL AND restoredAt IS NULL
      AND id IN (SELECT id FROM recovery_locations WHERE owner = ? AND parentId = ?)`);
    let updated = 0;
    for (const [parentId, path] of paths) updated += Number(update.run(path, owner, owner, parentId).changes);
    if (updated) db.prepare("UPDATE accounts SET revision = ? WHERE owner = ?").run(randomUUID(), owner);
    return updated;
  });
}

const orderBy: Record<Sort, string> = {
  newest: "deletedAt IS NULL, deletedAt DESC, id",
  oldest: "deletedAt IS NULL, deletedAt ASC, id",
  name: "name COLLATE NOCASE, id",
  nameDesc: "name COLLATE NOCASE DESC, id",
  size: "bytes IS NULL, bytes DESC, id",
  smallest: "bytes IS NULL, bytes ASC, id",
  type: "fileType COLLATE NOCASE, name COLLATE NOCASE, id",
  typeDesc: "fileType COLLATE NOCASE DESC, name COLLATE NOCASE, id",
  path: "path COLLATE NOCASE, name COLLATE NOCASE, id",
  pathDesc: "path COLLATE NOCASE DESC, name COLLATE NOCASE, id",
  confirmed: "(purgedAt IS NOT NULL OR restoreConfirmed = 1) DESC, id",
  unconfirmed: "(purgedAt IS NOT NULL OR restoreConfirmed = 1) ASC, id",
};

export class InvalidPattern extends Error {}

function searchFilter(owner: string, view: View, query: string, mode: SearchMode = "text", rules?: SearchRule[], range: DeletedRange = {}) {
  const status = { current: "1", recoverable: "restoredAt IS NULL AND purgedAt IS NULL", restored: "restoredAt IS NOT NULL", deleted: "purgedAt IS NOT NULL" };
  const conditions = ["owner = ?", status[view]];
  const args = [owner];
  if (range.deletedFrom) {
    conditions.push("deletedAt >= ?");
    args.push(range.deletedFrom);
  }
  if (range.deletedBefore) {
    conditions.push("deletedAt < ?");
    args.push(range.deletedBefore);
  }
  const searches = rules ?? [{ query, regex: mode !== "text", exclude: mode === "exclude" }];
  for (const [index, rule] of searches.entries()) {
    if (rule.enabled === false || !rule.query) continue;
    let condition: string;
    if (rule.regex) {
      if (rule.query.length > 200) throw new InvalidPattern("Use a pattern of 200 characters or fewer.");
      let pattern: RE2JS;
      try {
        pattern = RE2JS.compile(rule.query, RE2JS.CASE_INSENSITIVE);
      } catch (error) {
        throw new InvalidPattern(`Pattern ${index + 1}: ${error instanceof Error ? error.message : "Invalid expression."}`);
      }
      const fn = `file_matches_${index}`;
      database().function(fn, { deterministic: true }, (name, path) =>
        Number(pattern.test(String(name)) || pattern.test(String(path))));
      condition = `${fn}(name, path)`;
    } else if (view !== "current" && [...rule.query].length >= 3) {
      condition = "rowid IN (SELECT rowid FROM file_search WHERE file_search MATCH ?)";
      args.push(`"${rule.query.replaceAll('"', '""')}"`);
    } else {
      const term = `%${rule.query.replace(/[\\%_]/g, "\\$&")}%`;
      condition = `(name LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')`;
      args.push(term, term);
    }
    conditions.push(rule.exclude ? `NOT (${condition})` : condition);
  }
  return { filter: conditions.join(" AND "), args };
}

function includeTypes(search: { filter: string; args: string[] }, fileTypes: string[] = []) {
  if (!fileTypes.length) return search;
  return {
    filter: `${search.filter} AND file_extension(name) IN (SELECT value FROM json_each(?))`,
    args: [...search.args, JSON.stringify(fileTypes)],
  };
}

export function readFiles(account: Account | undefined, view: View, query: string, sort: Sort, page: number, size: number, mode: SearchMode = "text", fileTypes: string[] = [], rules?: SearchRule[], folder?: string[], range?: DeletedRange) {
  const search = searchFilter(account?.owner ?? "", view, query, mode, rules, range);
  const { filter, args } = includeTypes(search, fileTypes);
  if (!account) return { files: [], availableTypes: [], total: 0, current: 0, currentSyncedAt: null, recoverable: 0, restored: 0, deleted: 0, page: 1, pages: 1 };
  const db = database();
  if (!demo) locations(db);
  const { recoverable, restored, deleted } = db.prepare(`SELECT count(*) FILTER (WHERE restoredAt IS NULL AND purgedAt IS NULL) AS recoverable,
    count(*) FILTER (WHERE restoredAt IS NOT NULL) AS restored, count(purgedAt) AS deleted FROM recovery_files WHERE owner = ?`)
    .get(account.owner) as { recoverable: number; restored: number; deleted: number };
  const snapshot = db.prepare("SELECT count, syncedAt FROM current_snapshots WHERE owner = ?").get(account.owner);
  const source = view === "current" ? "current_files" : "recovery_files";
  const typeCounts = db.prepare(`SELECT file_extension(name) AS ext, count(*) AS n FROM ${source}
    WHERE ${search.filter} GROUP BY ext ORDER BY ext`).all(...search.args) as { ext: string; n: number }[];
  const availableTypes = typeCounts.map(({ ext }) => ext);
  const included = new Set(fileTypes);
  const total = typeCounts.reduce((sum, { ext, n }) => sum + (included.size === 0 || included.has(ext) ? n : 0), 0);
  let entries = total;
  let folders: { name: string; count: number }[] = [];
  let fileFilter = filter;
  const fileArgs = [...args];
  if (folder) {
    const children = new Map<string, number>();
    const directPaths: string[] = [];
    let directCount = 0;
    const paths = db.prepare(`SELECT path, count(*) AS n FROM ${source} WHERE ${filter} GROUP BY path`);
    for (const row of paths.iterate(...args)) {
      const raw = String(row.path);
      // An empty path gets its own branch, distinct from a known root directory.
      const segments = raw.trim() ? raw.split("/").map(part => part.trim()).filter(Boolean) : [""];
      if (!folder.every((part, index) => segments[index] === part)) continue;
      const child = segments[folder.length];
      if (child === undefined) {
        directPaths.push(raw);
        directCount += Number(row.n);
      } else {
        children.set(child, (children.get(child) ?? 0) + Number(row.n));
      }
    }
    folders = [...children].sort(([a], [b]) => sort === "nameDesc" ? b.localeCompare(a) : a.localeCompare(b)).map(([name, count]) => ({ name, count }));
    entries = folders.length + directCount;
    fileFilter += " AND path IN (SELECT value FROM json_each(?))";
    fileArgs.push(JSON.stringify(directPaths));
  }
  const pages = Math.max(1, Math.ceil(entries / size));
  const currentPage = Math.min(page, pages);
  const order = view !== "recoverable" && (sort === "newest" || sort === "oldest")
    ? `${view === "current" ? "modifiedAt IS NULL, modifiedAt" : view === "deleted" ? "purgedAt" : "restoredAt"} ${sort === "newest" ? "DESC" : "ASC"}, id`
    : orderBy[sort];
  const dates = view === "current" ? "modifiedAt, NULL AS deletedAt, NULL AS restoredAt, NULL AS purgedAt, 0 AS restoreConfirmed"
    : "deletedAt, restoredAt, purgedAt, restoreConfirmed";
  const offset = (currentPage - 1) * size;
  const pageFolders = folders.slice(offset, offset + size);
  const files = db.prepare(`SELECT id, name, file_extension(name) AS fileType, path, bytes, ${dates} FROM ${source}
    WHERE ${fileFilter} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...fileArgs, size - pageFolders.length, Math.max(0, offset - folders.length)) as CatalogView["files"];
  return { files, folderListing: folder ? { folders: pageFolders, entries } : undefined, availableTypes, total, current: Number(snapshot?.count ?? 0), currentSyncedAt: snapshot ? String(snapshot.syncedAt) : null, recoverable, restored, deleted, page: currentPage, pages };
}

export function resolveSelection(owner: string, selection: SelectionRequest, view: "recoverable" | "restored" = "recoverable") {
  const db = database();
  if ("ids" in selection) {
    const { filter } = searchFilter(owner, view, "");
    const lookup = db.prepare(`SELECT id FROM recovery_files WHERE ${filter} AND id = ?`);
    return [...new Set(selection.ids)].filter((id) => lookup.get(owner, id));
  }
  const { filter, args } = includeTypes(searchFilter(owner, view, selection.query, selection.mode, selection.rules, selection), selection.fileTypes);
  const excluded = new Set(selection.exclude);
  return (db.prepare(`SELECT id FROM recovery_files WHERE ${filter} ORDER BY ${orderBy.newest}`).all(...args) as { id: string }[])
    .map(({ id }) => id).filter((id) => !excluded.has(id));
}

export function markRestored(owner: string, ids: string[]) {
  if (!ids.length) return;
  transaction((db) => {
    const mark = db.prepare("UPDATE recovery_files SET restoredAt = ?, restoreConfirmed = 1, scan = COALESCE((SELECT scan FROM accounts WHERE owner = recovery_files.owner), scan) WHERE owner = ? AND id = ? AND restoredAt IS NULL AND purgedAt IS NULL");
    const now = new Date().toISOString();
    for (const id of ids) mark.run(now, owner, id);
    db.prepare("UPDATE accounts SET revision = ? WHERE owner = ?").run(randomUUID(), owner);
  });
}

export function purgeTargets(owner: string, ids: string[]) {
  const groups = new Map<string, { id: string; documentId: string }[]>();
  const lookup = demo ? null : database().prepare(`SELECT json_extract(document, '$.zone') AS zone,
    json_extract(document, '$.docwsid') AS documentId FROM recovery_tombstones WHERE owner = ? AND id = ?`);
  for (const id of ids) {
    const row = lookup ? lookup.get(owner, id) : { zone: "demo", documentId: id };
    if (!row || typeof row.zone !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(row.zone) ||
        row.zone === "." || row.zone === ".." || typeof row.documentId !== "string" || !row.documentId) return null;
    const group = groups.get(row.zone) ?? [];
    group.push({ id, documentId: row.documentId });
    groups.set(row.zone, group);
  }
  return groups;
}

export function markPurged(owner: string, ids: string[]) {
  transaction((db) => {
    const mark = db.prepare(`UPDATE recovery_files SET purgedAt = ?
      WHERE owner = ? AND id = ? AND restoredAt IS NULL AND purgedAt IS NULL`);
    const now = new Date().toISOString();
    for (const id of ids) mark.run(now, owner, id);
    db.prepare("UPDATE accounts SET revision = ? WHERE owner = ?").run(randomUUID(), owner);
  });
}

export function demoUnavailableIds(owner: string) {
  const rows = database().prepare("SELECT id FROM recovery_files WHERE owner = ? AND (restoredAt IS NOT NULL OR purgedAt IS NOT NULL)")
    .all(owner) as { id: string }[];
  const skipped = new Set(rows.map(({ id }) => id));
  if (demo) for (const row of database().prepare("SELECT id FROM demo_deleted WHERE owner = ?").all(owner)) skipped.add(String(row.id));
  return skipped;
}

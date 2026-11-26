export type RecoveryFile = {
  id: string;
  name: string;
  path: string;
  modifiedAt?: string | null;
  deletedAt: string | null;
  bytes: number | null;
  restoredAt: string | null;
  purgedAt: string | null;
  restoreConfirmed: number;
};

export const sorts = ["newest", "oldest", "name", "nameDesc", "size", "smallest", "type", "typeDesc", "path", "pathDesc", "confirmed", "unconfirmed"] as const;
export type Sort = (typeof sorts)[number];
export const pageSizes = [25, 50, 100] as const;
export type View = "recoverable" | "restored" | "deleted" | "current";
export type Action = "connect" | "sync" | "restore" | "delete" | "refresh" | "syncCurrent" | "resolveRestoredFolders";

export type Job = {
  action: Action;
  state: "running" | "paused" | "stopped" | "done" | "error";
  message: string;
  stopRequested?: boolean;
  pauseRequested?: boolean;
  resumeInPlace?: boolean;
  processed: number;
  total: number;
  confirmed: number;
  eta?: { phase: "restore" | "drive" | "index" | "folders"; seconds: number | null; totalKnown: boolean; waiting?: boolean };
  folderProgress?: { checked: number; total: number };
  retryAt?: number;
  restoredPerMinute?: number;
  syncedPerMinute?: number;
  lastConfirmationMs?: number;
  folderLookupMs?: number;
  pages: number;
};

export type CatalogView = CatalogStatus & {
  files: (RecoveryFile & { fileType: string })[];
  folderListing?: { folders: { name: string; count: number }[]; entries: number };
  availableTypes: string[];
  page: number;
  pages: number;
  total: number;
  current: number;
  currentSyncedAt: string | null;
  recoverable: number;
  restored: number;
  deleted: number;
};

export type CatalogStatus = {
  catalogVersion: string;
  syncedAt: string | null;
  driveCheckpoint: { files: number; folders: number } | null;
  checkpoint: { count: number; pages: number } | null;
  revision: string | null;
  connection: "offline" | "waiting" | "connected";
  demo: boolean;
  job: Job | null;
  fileJob: Job | null;
  refreshJob: Job | null;
  canRefreshDuringRestore: boolean;
  canActDuringSync: boolean;
};

export type SearchMode = "text" | "regex" | "exclude";

export type SearchRule = { query: string; regex: boolean; exclude: boolean; enabled?: boolean };

export function isSearchRules(value: unknown): value is SearchRule[] {
  return Array.isArray(value) && value.every((rule) => rule && typeof rule.query === "string" &&
    rule.query.length <= 200 && typeof rule.regex === "boolean" && typeof rule.exclude === "boolean" &&
    (rule.enabled === undefined || typeof rule.enabled === "boolean"));
}

export type DeletedRange = { deletedFrom?: string; deletedBefore?: string };

export type SelectionRequest =
  | { ids: string[] }
  | (DeletedRange & { query: string; mode?: SearchMode; rules?: SearchRule[]; fileTypes?: string[]; exclude: string[]; count: number });

export function normalizeQuery(query: string, mode: SearchMode = "text") {
  if (mode !== "text") return query;
  return query.replaceAll("\0", "").trim().slice(0, 200);
}

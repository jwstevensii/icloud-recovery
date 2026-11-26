import type { FolderRecord } from "./catalog";

const rootId = "FOLDER::com.apple.CloudDocs::root";
const lookupBatchSize = 20;
const maxDepth = 64;

export async function resolveFolderPaths(
  { known, missing }: { known: FolderRecord[]; missing: string[] },
  lookup: (ids: string[]) => Promise<FolderRecord[]>,
  concurrency = 1,
) {
  const folders = new Map(known.map((entry) => [entry.id, entry]));
  const visited = new Set([rootId]);
  let frontier = missing;
  let interrupted = false;

  for (let depth = 0; frontier.length && depth < maxDepth; depth++) {
    const current = [...new Set(frontier)].filter((id) => !visited.has(id));
    const fetchIds = current.filter((id) => !folders.has(id) && /^(FOLDER|APP_LIBRARY)::/.test(id));
    let offset = 0;
    async function fetchBatches() {
      while (!interrupted && offset < fetchIds.length) {
        const batch = fetchIds.slice(offset, offset + lookupBatchSize);
        offset += batch.length;
        try {
          const entries = await lookup(batch);
          for (const entry of entries) folders.set(entry.id, entry);
        } catch {
          interrupted = true;
        }
      }
    }
    const workers = Math.min(concurrency, Math.ceil(fetchIds.length / lookupBatchSize));
    await Promise.all(Array.from({ length: workers }, fetchBatches));
    for (const id of current) visited.add(id);
    frontier = current.flatMap((id) => {
      const parent = folders.get(id)?.parentId;
      return parent && !visited.has(parent) ? [parent] : [];
    });
  }

  const paths = new Map<string, string>();
  for (const parent of missing) {
    const seen = new Set<string>();
    const names = [];
    let id = parent;
    while (id !== rootId && !seen.has(id)) {
      seen.add(id);
      const folder = folders.get(id);
      if (!folder?.name || !folder.parentId) break;
      names.push(folder.name);
      id = folder.parentId;
    }
    if (id === rootId) paths.set(parent, ["iCloud Drive", ...names.reverse()].join(" / "));
  }
  return { paths, interrupted };
}

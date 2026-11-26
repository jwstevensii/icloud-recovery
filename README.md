# iCloud Recovery

A local interface for syncing, searching, and restoring large iCloud Data Recovery catalogs. SQLite caches the file metadata and sync checkpoints. Restored file contents return to iCloud Drive.

## Run on your Mac

Each live sync saves Apple's complete per-file JSON object in the `document` column of `recovery_tombstones`. Join it to `recovery_files` on `owner` and `id`. For example, `json_extract(document, '$.urls.url_download')` reads the download URL. Previously cached items gain their original fields when iCloud returns them again.

Install Node.js 24 or later, pnpm, and Google Chrome. From this repository run:

```sh
pnpm install
pnpm dev
```

Open [127.0.0.1:3000](http://127.0.0.1:3000), or use the port printed by Next.js.

1. Click **Connect to iCloud**. Sign in and complete any verification in the separate Chrome window, then click **Restore Files** on Apple's Data Recovery page. Leave that window open.
2. Click **Sync files**. The app follows Apple's pagination and commits each page to SQLite. If interrupted, reconnect if needed and click **Resume sync**. Choose **Start sync over** if Apple rejects an older continuation cursor.
3. Search by filename or folder path. Select items across pages, or use the header checkbox and **Select all matches** to select the full result. Open **Actions** and choose **Restore selected** or **Permanently delete selected**, then confirm the item count. Permanent deletion removes the selection from iCloud Recovery. The **Restored** view shows the items confirmed by Apple.

The catalog is stored in `.recovery/catalog.sqlite` by default. Sign-in happens on Apple's site in a dedicated browser session. You can search the last cached catalog after disconnecting. The app requires a live session for the account that owns the catalog before restoring its items.

Apple makes eligible deleted files available for up to 30 days. This app uses the iCloud web endpoints identified by the [icloud-restore project](https://github.com/odysseus0/icloud-restore). Where iCloud can resolve the original parent folders, the catalog displays their path in the **Path** column and includes it in search. Files with unresolved parents still appear in filename search. See [Apple's recovery guide](https://support.apple.com/en-qa/guide/icloud/mmae56ea1ca5/icloud).

## Demo

```sh
RECOVERY_DEMO=1 pnpm dev
```

Click **Sync files** to load 52,480 sample items and try search, pagination, and simulated restore. Demo data uses `.recovery/demo.sqlite`.

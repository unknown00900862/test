# FamilySafety archive to Google Drive: one-time setup (about 15 minutes, free)

Every day, data older than 7 days is moved from the free database (Firestore + Cloudinary) into one
zip file per phone per day, in your Google Drive folder **FamilySafety Archive**. The dashboard's
**Archive** page opens any of those days again. ⭐ important items, calls and contacts stay in the
dashboard and are never archived. The job runs on GitHub's free servers at **3:00 PM IST**, so your
PC does not need to be on.

You do steps 1 to 4 yourself (they are your accounts and passwords). Claude can do step 3's upload
for you if you want.

## 1. Google Cloud: allow the archive to use your Drive
Open https://console.cloud.google.com and pick the project **family-safety-82898** (top bar).

1. **APIs & Services → Library**: search for **Google Drive API** and click **Enable**.
2. **Google Auth Platform → Branding** (older menus call it *OAuth consent screen*): app name
   `FamilySafety Archive`, and your email as the support and developer contact. Under **Audience**,
   choose *External*, then press **Publish app** so it is "In production".
   This matters: an app left in "Testing" stops working after 7 days.
3. **Clients → Create client → Web application**:
   - Authorized JavaScript origins: `https://familysafety-live.web.app`
   - Authorized redirect URIs: `http://localhost:8765/`
   - Click Create, then copy the **Client ID** and the **Client secret**.

## 2. Sign in to Drive once (on this PC)
```powershell
cd D:\Project\FamilySafety\archive
python drive_setup.py
```
Paste the Client ID and the Client secret. The browser opens:
1. Choose the Google account whose Drive should hold the archive.
2. You'll see "Google hasn't verified this app". Click **Advanced → Go to FamilySafety Archive**. It's your own app.
3. Click **Allow**. The app only gets access to the files it creates itself, not the rest of your Drive.

This creates `drive_token.json`. Keep it private and never upload it anywhere.

## 3. GitHub: a PRIVATE repository that runs the job daily
1. Create a new repository, for example `familysafety-archive`, and set it to **Private**.
   It must be private: on a public repository, anyone could read the job's logs.
2. Add these two files from this folder: `archive_job.py` and `.github/workflows/archive.yml`.

## 4. GitHub secrets
Open the repository, then **Settings → Secrets and variables → Actions → New repository secret**,
and add each of these:

| Secret | Where to find it |
|---|---|
| `FS_EMAIL`, `FS_PASSWORD` | The app's Firebase login: `LOGIN_EMAIL` / `LOGIN_PASSWORD` in `app/src/main/java/.../Config.kt` |
| `CLD_API_KEY`, `CLD_API_SECRET` | `maintenance/config.json` (`api_key`, `api_secret`) |
| `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET` | From step 1.3 |
| `GDRIVE_REFRESH_TOKEN` | The `refresh_token` value inside `drive_token.json` |

## 5. First run
1. Open **Actions → FamilySafety archive → Run workflow**, set *dry_run* to `1`, and run it.
   This only reads data and builds the zips; nothing is uploaded or deleted. Check that the log
   lists days.
2. Run it again with *dry_run* `0`. It archives up to 3 days per phone per run, oldest first, so a
   backlog of old days is cleared within a few days.
3. Open the dashboard's **Archive** page. The days appear there; the first time you open one, sign
   in to Google.

After the first real run, the phones stop deleting their own 7-day-old screenshots (the archive
keeps everything instead).

## Safety
- Each zip is uploaded and **verified** (size + checksum) **before** anything is deleted.
- ⭐ important screenshots, hours, days and chats, deletion evidence, calls and contacts are never archived.
- Free limits: Google Drive gives 15 GB, shared with Gmail. At the current capture rate that is
  roughly 4 to 6 months; the dashboard's Archive page shows the total size.

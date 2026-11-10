# Downloads in the Windows and Android apps — work in progress

Status on 2026-11-02: **code done, both apps built, nothing committed or deployed.**
Pick up from "What's left". The design is in ARCHITECTURE.md §13.1 (Android) and §13.2
(Windows).

## The problem

Employees using the Android app (Capacitor, `frontend/android/`) or the Windows app
(Tauri, `desktop/`) couldn't save files: a chat document (the round download button),
photos and videos from the viewer, the chat CSV export, and the Credentials PDF. In a
normal browser all of these work.

| Where | Cause |
|---|---|
| Android, chat files | The download buttons pointed at the static `/media/<file>` URL: no `Content-Disposition: attachment` and an internal name (`<session>-<msgId>.<ext>`). The WebView opened images/videos inline and saved other files under the wrong name. |
| Android, CSV export and Credentials PDF | Built in the page as `blob:` URLs. The WebView can't download `blob:` and DownloadManager only fetches http(s). |
| Android 6–9 phones | DownloadManager writes into the public Downloads folder, which needs `WRITE_EXTERNAL_STORAGE` below Android 10; it wasn't declared. |
| Windows app | WebView2 does save every download into Downloads, but shows nothing, so a click looked like it did nothing. |

## The fix (uncommitted)

Goal: **a web deploy alone makes downloads work in the apps employees already have**
(APK 1.0.2, Windows 1.0.0). The new app builds only add extras.

Web + backend (reaches both apps by a normal VPS deploy):
- Chat files link to `/api/wa/company/media/:chatId/:msgId?download=1` (attachment, real
  name): `ChatPanel.tsx` (`DocumentTile`), `MediaViewer.tsx`, `ContactInfoPanel.tsx`.
- CSV export and Credentials PDF in the Android app: the page sends `X-Download-Ticket: 1`;
  the server parks the file for 2 minutes behind an owner-only link
  (`backend/src/util/download-tickets.js`, `GET /api/downloads/:token` in
  `backend/src/routes/downloads.js`) and the page opens it (`openDownload`,
  `frontend/lib/native/save-file.ts`). Elsewhere they still save as a blob (`saveBlob`).
- Windows app 1.0.0: the site shows an in-page "Saving <name>" toast on download clicks
  (`watchDesktopDownloads` in `frontend/lib/native/tauri.ts`, mounted in `AuthGate`).

Android APK 1.0.3 (optional extra): declares `WRITE_EXTERNAL_STORAGE`
(`maxSdkVersion 28`) and asks for it on the first download, for Android 6–9 phones.
Built 2026-11-02, same certificate as 1.0.2 (SHA-256 `a9269727…f9393`), in
`releases/4XBO-Support-1.0.3-release.apk`.

Windows 1.0.1 (optional extra): "Saved to Downloads: <name>" / "Download failed" toast
when a download ends, and `window.__FOURXBO_DOWNLOAD_TOASTS__` so the site skips its own
hint. In `releases/4XBO-Support_1.0.1_x64-setup.exe`; building it needs the Windows SDK
(`winget install --id Microsoft.WindowsSDK.10.0.26100`).

Checked on 2026-11-02:
- backend tests (117) pass, including a new one for the Credentials PDF link (owner gets
  the PDF twice, another user 404, signed out 401);
- chat CSV link mode against the dev DB: same CSV as the normal export (1,584 rows);
- Windows 1.0.1 installed on this PC: a download landed in Downloads and the toast showed;
- frontend typecheck.

## What's left

1. **Commit and push.**
2. **Deploy** on the VPS (`scripts/deploy.sh`): this alone fixes downloads in the
   existing apps (Android 10+; Android 6–9 also needs APK 1.0.3).
3. **Test on a phone** after the deploy: document button (PDF/xlsx), photo viewer
   Download, Export CSV, Credentials → Download PDF. Same in the Windows app.
4. **Publish** both files with `scripts/publish-app-file.sh` on the VPS so `/apps`
   serves them.

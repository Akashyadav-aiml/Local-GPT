// Saving files to the device.
//
// - saveBlob: a file the page built (the chat CSV export, the Credentials PDF),
//   in a browser or the Windows app, through a temporary <a download> link.
// - openDownload: a server URL that answers with `Content-Disposition:
//   attachment`. The Android app uses this for every download: its WebView
//   can't save a blob, so the server parks page-style files behind a
//   short-lived link (postForDownloadLink in lib/api.ts) and the WebView hands
//   that URL to Android's DownloadManager (MainActivity.java), which saves it
//   into Downloads. Works in every APK version, so a web deploy is enough.

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Give the browser a moment to start the download before freeing the bytes.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function openDownload(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

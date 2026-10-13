package com.fourxbo.portal;

import android.app.DownloadManager;
import android.content.Context;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;

/**
 * Capacitor shell for the 4XBO portal.
 *
 * The web app offers downloads as a real `<a href="/media/..." download>`.
 * A browser honours that; an Android WebView does NOT unless a
 * DownloadListener is registered — which is why "download any file" did
 * nothing in the APK while working fine in Chrome.
 *
 * `/media/*` is auth-gated and DownloadManager runs outside the WebView with
 * none of its cookies, so the session cookie is copied onto the request by
 * hand or every download comes back as an HTML 401 page.
 *
 * targetSdk is 35: writing into the public Downloads directory via
 * DownloadManager needs no storage permission under scoped storage.
 */
public class MainActivity extends BridgeActivity {

  @Override
  public void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    registerDownloadListener();
  }

  private void registerDownloadListener() {
    if (getBridge() == null || getBridge().getWebView() == null) return;

    getBridge()
      .getWebView()
      .setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
        // blob: / data: URLs are generated inside the page (the CSV export
        // builds one via URL.createObjectURL). DownloadManager can only
        // fetch http(s), so tell the user plainly instead of failing mute.
        if (!URLUtil.isNetworkUrl(url)) {
          Toast
            .makeText(this, "This file can only be saved from a browser.", Toast.LENGTH_LONG)
            .show();
          return;
        }

        try {
          String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
          DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));

          // The auth cookie — without this the portal returns 401.
          String cookie = CookieManager.getInstance().getCookie(url);
          if (cookie != null && !cookie.isEmpty()) {
            request.addRequestHeader("Cookie", cookie);
          }
          if (userAgent != null && !userAgent.isEmpty()) {
            request.addRequestHeader("User-Agent", userAgent);
          }

          if (mimeType != null && !mimeType.isEmpty()) {
            request.setMimeType(mimeType);
          }
          request.setTitle(fileName);
          request.setDescription("4XBO Support");
          request.setNotificationVisibility(
            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
          );
          request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);

          DownloadManager manager =
            (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
          if (manager == null) {
            Toast.makeText(this, "Downloads unavailable on this device.", Toast.LENGTH_LONG).show();
            return;
          }
          manager.enqueue(request);
          Toast.makeText(this, "Downloading " + fileName, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
          // Never let a download crash the shell — the inbox keeps working.
          Toast.makeText(this, "Download failed.", Toast.LENGTH_LONG).show();
        }
      });
  }
}

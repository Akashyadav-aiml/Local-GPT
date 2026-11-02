package com.fourxbo.portal;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

/**
 * Capacitor shell for the 4XBO portal.
 *
 * Downloads: the web app offers every file as an http(s) URL that answers
 * with Content-Disposition: attachment (chat attachments via `?download=1`,
 * the app installers, and short-lived `/api/downloads/<token>` links for
 * files the server builds on request: the chat CSV export, the Credentials
 * PDF). The WebView hands that URL to the DownloadListener below instead of
 * opening it. Android's DownloadManager fetches it outside the WebView,
 * without its cookies, so the session cookie is copied onto the request or
 * every download comes back as a 401 page.
 *
 * Android 10+ writes into the public Downloads folder without any permission.
 * Android 6–9 needs WRITE_EXTERNAL_STORAGE for that folder: it is asked for on
 * the first download, and that tap is skipped (the toast says to tap again).
 */
public class MainActivity extends BridgeActivity {

  private static final int STORAGE_REQUEST = 4210;

  @Override
  public void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    registerDownloadListener();
  }

  /**
   * True when the public Downloads folder can be written. On Android 6–9
   * without the permission it asks for it, tells the user to try again and
   * returns false.
   */
  private static boolean canWriteDownloads(Activity activity) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return true;
    if (
      ContextCompat.checkSelfPermission(activity, Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
      PackageManager.PERMISSION_GRANTED
    ) {
      return true;
    }
    ActivityCompat.requestPermissions(
      activity,
      new String[] { Manifest.permission.WRITE_EXTERNAL_STORAGE },
      STORAGE_REQUEST
    );
    Toast.makeText(activity, "Allow storage access, then tap Download again.", Toast.LENGTH_LONG).show();
    return false;
  }

  private void registerDownloadListener() {
    if (getBridge() == null || getBridge().getWebView() == null) return;

    getBridge()
      .getWebView()
      .setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
        // blob: / data: URLs are built inside the page; DownloadManager can
        // only fetch http(s). The web app never offers those here.
        if (!URLUtil.isNetworkUrl(url)) {
          Toast.makeText(this, "Couldn't save this file here. Try it from a browser.", Toast.LENGTH_LONG).show();
          return;
        }
        if (!canWriteDownloads(this)) return;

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

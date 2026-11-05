package com.fourxbo.portal;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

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
 *
 * Links (1.0.4): a link that asks for a new window (an <a target="_blank">,
 * including the chat's links, or window.open(), from the page or a frame
 * such as Meetings) opens in the phone's default browser and the app stays
 * where it is. See installNewWindowHandler().
 */
public class MainActivity extends BridgeActivity {

  private static final int STORAGE_REQUEST = 4210;

  @Override
  public void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    registerDownloadListener();
    installNewWindowHandler();
  }

  /**
   * Capacitor's WebView has no multiple windows, so a target="_blank" link or
   * window.open() either did nothing or replaced the portal with the page.
   * With multiple windows on, every new-window request reaches
   * onCreateWindow: a throwaway WebView receives it, and its first URL is
   * routed by openLink() before anything loads. Capacitor's own chrome
   * client (file chooser, permissions, console) is kept by subclassing it.
   * Links in the same window keep Capacitor's rule (other hosts go to the
   * browser in Bridge.launchIntent).
   */
  private void installNewWindowHandler() {
    final WebView main = getBridge().getWebView();
    WebSettings settings = main.getSettings();
    settings.setSupportMultipleWindows(true);
    settings.setJavaScriptCanOpenWindowsAutomatically(true);
    main.setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
      @Override
      public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
        final WebView popup = new WebView(view.getContext());
        final Handler ui = new Handler(Looper.getMainLooper());
        // One flag for "routed or thrown away", so the popup is destroyed exactly once.
        final boolean[] done = { false };
        popup.setWebViewClient(new WebViewClient() {
          private void route(String url) {
            if (done[0] || url == null || url.isEmpty() || url.equals("about:blank")) return;
            done[0] = true;
            popup.stopLoading();
            openLink(Uri.parse(url));
            // A popup is never attached to a window, so View.post would never run: use the main looper.
            ui.post(popup::destroy);
          }

          @Override
          public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
            route(request.getUrl().toString());
            return true;
          }

          @Override
          public boolean shouldOverrideUrlLoading(WebView v, String url) {
            route(url);
            return true;
          }

          // Some WebView versions start a popup's first load without asking above.
          @Override
          public void onPageStarted(WebView v, String url, Bitmap favicon) {
            route(url);
          }
        });
        WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
        transport.setWebView(popup);
        resultMsg.sendToTarget();
        // A window that never navigates (window.open() with no URL, javascript:) is dropped after a while.
        ui.postDelayed(() -> {
          if (done[0]) return;
          done[0] = true;
          popup.destroy();
        }, 10_000);
        return true;
      }
    });
  }

  /**
   * Where a new-window link goes: the portal's own pages stay in the app
   * (a file link there still reaches the DownloadListener); http(s), mailto
   * and tel go to the phone's default app for them; anything else
   * (javascript:, file:, intent:, …) is dropped.
   */
  private void openLink(Uri url) {
    String scheme = url.getScheme() == null ? "" : url.getScheme().toLowerCase();
    Uri app = Uri.parse(getBridge().getAppUrl());
    boolean web = scheme.equals("http") || scheme.equals("https");
    if (web && app.getHost() != null && app.getHost().equalsIgnoreCase(url.getHost()) && scheme.equals(app.getScheme())) {
      getBridge().getWebView().loadUrl(url.toString());
      return;
    }
    if (!web && !scheme.equals("mailto") && !scheme.equals("tel")) return;
    try {
      startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
    } catch (ActivityNotFoundException e) {
      Toast.makeText(this, "No app on this phone can open that link.", Toast.LENGTH_SHORT).show();
    }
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

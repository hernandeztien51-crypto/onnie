package dev.onnie.app;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;

/** One window onto an Onnie engine: the one inside this app, or one running in Termux. */
public class MainActivity extends Activity {
  private static final String LINK = "http://(127\\.0\\.0\\.1|localhost):\\d+/#[\\w-]{8,}";
  private WebView web;
  private TextView message;
  private SharedPreferences prefs;
  private String base, token, zipProject;
  private boolean failed;
  private final Handler ui = new Handler(Looper.getMainLooper());

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    prefs = getSharedPreferences("app", MODE_PRIVATE);
    FrameLayout root = new FrameLayout(this);
    web = new WebView(this);
    web.setBackgroundColor(getColor(R.color.paper));
    web.setVisibility(View.INVISIBLE);
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true); s.setDomStorageEnabled(true); s.setAllowFileAccess(false); s.setAllowContentAccess(false);
    web.addJavascriptInterface(new Bridge(), "OnnieApp");
    web.setWebViewClient(new WebViewClient() {
      // The bridge must never reach a page Onnie did not serve, so everything else opens in the browser.
      @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
        String u = r.getUrl().toString();
        if (base != null && u.startsWith(base + "/")) return false;
        browse(u);
        return true;
      }
      @Override public void onPageFinished(WebView v, String u) {
        if (failed || base == null || !u.startsWith(base)) return;
        web.setVisibility(View.VISIBLE); message.setVisibility(View.GONE);
      }
      @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
        if (!r.isForMainFrame()) return;
        failed = true;
        if (remote() != null) say("Onnie in Termux is not answering.\n\nStart it there with \u201connie app\u201d and paste its new link, or tap here to use the one in this app.", x -> builtin());
        else say("Lost the engine. Tap to restart it.", x -> connect());
      }
    });
    message = new TextView(this);
    message.setGravity(Gravity.CENTER); message.setTextSize(17); message.setPadding(64, 64, 64, 64);
    root.addView(web);
    root.addView(message, new FrameLayout.LayoutParams(-1, -1));
    setContentView(root);
    if (Build.VERSION.SDK_INT >= 30) root.setOnApplyWindowInsetsListener((v, in) -> {
      Insets b = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
      int[] at = new int[2]; v.getLocationInWindow(at); // older layouts already sit below the bars
      v.setPadding(b.left, Math.max(0, b.top - at[1]), b.right, at[1] > 0 ? 0 : b.bottom);
      return in;
    });
    if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != 0) requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 1);
    EngineService.channels(this);
    connect();
  }

  private String remote() { return prefs.getString("remote", null); }

  private void say(String text, View.OnClickListener tap) {
    ui.post(() -> { web.setVisibility(View.INVISIBLE); message.setVisibility(View.VISIBLE); message.setText(text); message.setOnClickListener(tap); });
  }
  private void show(String link) {
    int h = link.indexOf("/#");
    base = link.substring(0, h); token = link.substring(h + 2);
    ui.post(() -> { failed = false; web.loadUrl(link); });
  }

  private void connect() {
    if (remote() != null) { show(remote()); return; }
    say("Starting Onnie", null);
    EngineService.error = null;
    startForegroundService(new Intent(this, EngineService.class));
    new Thread(() -> {
      for (int n = 0; n < 2000; n++) {
        if (EngineService.url != null) { show(EngineService.url); return; }
        if (EngineService.error != null) { say(EngineService.error + "\nTap to try again.", x -> connect()); return; }
        try { Thread.sleep(150); } catch (InterruptedException e) { return; }
      }
      say("Onnie is taking too long to start. Tap to try again.", x -> connect());
    }).start();
  }
  private void builtin() { prefs.edit().remove("remote").apply(); connect(); }

  private void browse(String u) {
    try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u))); }
    catch (Exception e) { Toast.makeText(this, "No browser found.", Toast.LENGTH_LONG).show(); }
  }

  @Override protected void onResume() {
    super.onResume();
    if (remote() == null && base != null && EngineService.url == null && message.getVisibility() == View.GONE) connect(); // stopped from the notification
  }
  @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else moveTaskToBack(true); }

  /** What the page may ask the app to do. Links are checked again here, not only in the page. */
  class Bridge {
    @JavascriptInterface public void open(String u) { if (u.startsWith("http://127.0.0.1:") || u.startsWith("https://")) ui.post(() -> browse(u)); }
    @JavascriptInterface public boolean dark() { return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES; }
    @JavascriptInterface public boolean isRemote() { return remote() != null; }
    @JavascriptInterface public void connect(String link) { if (link.matches(LINK)) { prefs.edit().putString("remote", link).apply(); show(link); } }
    @JavascriptInterface public void useBuiltin() { builtin(); }
    @JavascriptInterface public void notify(String title, String text) {
      getSystemService(NotificationManager.class).notify(2, EngineService.note(MainActivity.this, EngineService.LOUD, title, text).setAutoCancel(true).build());
    }
    @JavascriptInterface public void saveZip(String project) {
      zipProject = project;
      startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/zip").putExtra(Intent.EXTRA_TITLE, project + ".zip"), 7);
    }
  }

  @Override protected void onActivityResult(int code, int result, Intent data) {
    if (code != 7 || result != RESULT_OK || data == null || data.getData() == null) return;
    Uri to = data.getData();
    String project = zipProject;
    new Thread(() -> {
      String text = "Saved.";
      try {
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/zip?project=" + URLEncoder.encode(project, "UTF-8")).openConnection();
        c.setRequestProperty("Authorization", "Bearer " + token);
        if (c.getResponseCode() != 200) throw new Exception("Onnie answered " + c.getResponseCode());
        try (InputStream in = c.getInputStream(); OutputStream out = getContentResolver().openOutputStream(to)) {
          byte[] b = new byte[65536];
          for (int n; (n = in.read(b)) > 0; ) out.write(b, 0, n);
        }
      } catch (Exception e) { text = "Could not save: " + e.getMessage(); }
      String done = text;
      ui.post(() -> Toast.makeText(this, done, Toast.LENGTH_LONG).show());
    }).start();
  }
}

package dev.onnie.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.system.Os;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Runs the Onnie engine (Node.js) in the background, so a task survives switching apps. */
public class EngineService extends Service {
  static final String QUIET = "engine", LOUD = "news";
  /** The address to open, once the engine is up. */
  static volatile String url;
  static volatile String error;
  private volatile Process process;
  private PowerManager.WakeLock wake;

  static void channels(Context c) {
    NotificationManager m = c.getSystemService(NotificationManager.class);
    m.createNotificationChannel(new NotificationChannel(QUIET, "Onnie is running", NotificationManager.IMPORTANCE_LOW));
    m.createNotificationChannel(new NotificationChannel(LOUD, "Finished tasks and questions", NotificationManager.IMPORTANCE_DEFAULT));
  }

  static Notification.Builder note(Context c, String channel, String title, String text) {
    Intent i = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    PendingIntent open = PendingIntent.getActivity(c, 0, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    return new Notification.Builder(c, channel).setSmallIcon(R.drawable.ic_note).setContentTitle(title).setContentText(text).setContentIntent(open);
  }

  @Override public IBinder onBind(Intent i) { return null; }

  @Override public int onStartCommand(Intent intent, int flags, int id) {
    channels(this);
    if (intent != null && "stop".equals(intent.getAction())) { stopForeground(true); stopSelf(); return START_NOT_STICKY; }
    PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, EngineService.class).setAction("stop"), PendingIntent.FLAG_IMMUTABLE);
    startForeground(1, note(this, QUIET, "Onnie is running", "Tap to open").setOngoing(true)
        .addAction(new Notification.Action.Builder(null, "Stop", stop).build()).build());
    if (process == null && wake == null) {
      wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "onnie:engine");
      wake.acquire(4 * 60 * 60 * 1000L);
      new Thread(this::run).start();
    }
    return START_NOT_STICKY;
  }

  private void run() {
    url = null; error = null;
    StringBuilder tail = new StringBuilder();
    try {
      File files = getFilesDir(), home = new File(files, "home"), bin = new File(files, "bin"), core = new File(files, "git-core"), app = new File(files, "engine"), npm = new File(files, "npm");
      String lib = getApplicationInfo().nativeLibraryDir;
      for (File d : new File[] {home, bin, core}) d.mkdirs();
      unpack("engine.zip", app);
      unpack("npm.zip", npm);
      script(new File(bin, "npm"), new File(npm, "bin/npm-cli.js"));
      script(new File(bin, "npx"), new File(npm, "bin/npx-cli.js"));
      // Android moves the app's folder on every update, so these links are remade at each start.
      link(lib + "/libonnie_node.so", new File(bin, "node"));
      link(lib + "/libonnie_git.so", new File(bin, "git"));
      link(lib + "/libonnie_git_remote_http.so", new File(core, "git-remote-http"));
      link(lib + "/libonnie_git_remote_http.so", new File(core, "git-remote-https"));
      ProcessBuilder b = new ProcessBuilder(lib + "/libonnie_node.so", new File(app, "android/start.mjs").getPath()).directory(home).redirectErrorStream(true);
      Map<String, String> env = b.environment();
      env.put("HOME", home.getPath());
      env.put("PATH", bin.getPath() + ":/system/bin:/system/xbin");
      env.put("TMPDIR", getCacheDir().getPath());
      env.put("GIT_EXEC_PATH", core.getPath());
      env.put("GIT_TEMPLATE_DIR", "");
      env.put("GIT_CONFIG_NOSYSTEM", "1");
      env.put("npm_config_script_shell", "/system/bin/sh");
      env.put("npm_config_update_notifier", "false");
      env.put("SHELL", "/system/bin/sh");
      env.put("LANG", "en_US.UTF-8");
      env.put("ONNIE_EMBEDDED", "1");
      process = b.start();
      BufferedReader r = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
      for (String l; (l = r.readLine()) != null; ) {
        if (l.startsWith("ONNIE_URL ")) { url = l.substring(10).trim(); continue; }
        android.util.Log.i("onnie", l);
        tail.append(l).append('\n');
        if (tail.length() > 2000) tail.delete(0, tail.length() - 2000);
      }
      error = "The engine stopped (code " + process.waitFor() + ").\n" + tail;
    } catch (Exception e) {
      error = "The engine could not start: " + e.getMessage();
    }
    url = null; process = null;
    stopForeground(true); stopSelf();
  }

  /** Copies bundled JavaScript out of the APK, once per installed version. */
  private void unpack(String asset, File app) throws Exception {
    PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
    File mark = new File(app, ".version");
    String want = info.versionCode + "-" + info.lastUpdateTime;
    if (mark.exists()) try (BufferedReader r = new BufferedReader(new java.io.FileReader(mark))) { if (want.equals(r.readLine())) return; }
    app.mkdirs(); mark.delete();
    String root = app.getCanonicalPath() + "/";
    byte[] buf = new byte[65536];
    try (ZipInputStream z = new ZipInputStream(getAssets().open(asset))) {
      for (ZipEntry e; (e = z.getNextEntry()) != null; ) {
        File f = new File(app, e.getName());
        if (!(f.getCanonicalPath() + "/").startsWith(root)) throw new IOException("bad path in " + asset);
        if (e.isDirectory()) { f.mkdirs(); continue; }
        f.getParentFile().mkdirs();
        try (OutputStream o = new FileOutputStream(f)) { for (int n; (n = z.read(buf)) > 0; ) o.write(buf, 0, n); }
      }
    }
    try (OutputStream o = new FileOutputStream(mark)) { o.write(want.getBytes(StandardCharsets.UTF_8)); }
  }

  private static void script(File at, File js) throws IOException {
    try (OutputStream o = new FileOutputStream(at)) { o.write(("#!/system/bin/sh\nexec node '" + js.getPath() + "' \"$@\"\n").getBytes(StandardCharsets.UTF_8)); }
    at.setExecutable(true, true);
  }
  private static void link(String to, File at) throws Exception {
    try { Os.remove(at.getPath()); } catch (Exception ignored) { /* first start */ }
    Os.symlink(to, at.getPath());
  }

  @Override public void onDestroy() {
    Process p = process;
    if (p != null) p.destroy();
    if (wake != null && wake.isHeld()) wake.release();
    super.onDestroy();
  }
}

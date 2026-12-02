package com.efb.test;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import android.content.pm.PackageInfo;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * EFB shell app.
 *  - The EFB home screen / top bar / local apps (checklists, calculator) live in a WebView ("shell")
 *    served from the app's bundled assets at https://appassets.androidplatform.net/.
 *  - Every website app (FSLabs, Navigraph, VATSIM Radar...) gets its OWN WebView placed underneath the
 *    EFB top bar. Because they are real top-level pages and not iframes, no site can block them.
 *  - A native draggable home button floats above everything.
 */
public class MainActivity extends Activity {
    static final String HOST = "appassets.androidplatform.net";

    FrameLayout root, container;
    WebView shell;
    FrameLayout orb;
    final Map<String, WebView> apps = new HashMap<>();
    String activeId = null;
    boolean orbPlaced = false;
    ValueCallback<Uri[]> fileUploadCallback;
    static final int FILE_CHOOSER_REQ = 2001;

    /* ---------------- OTA state ---------------- */
    static final int NATIVE_VERSION = 2;
    static final String[] OTA_WHITELIST = new String[] {
        "index.html", "manifest.webmanifest", "css", "js", "icons", "apps", "vendor"
    };
    volatile File activeOtaDir = null;
    volatile String activeOtaId = "";
    volatile String activeOtaVersion = "";
    volatile String activeOtaSource = "builtin";
    volatile String previousOtaId = "";
    volatile boolean otaInstalling = false;
    int apkVersionCode = 0;

    float dp(float v) { return v * getResources().getDisplayMetrics().density; }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (Build.VERSION.SDK_INT >= 28) {
            getWindow().getAttributes().layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        root = new FrameLayout(this);
        root.setBackgroundColor(0xFF050B14);

        shell = makeWebView(true);
        shell.addJavascriptInterface(new Bridge(), "EFBNative");
        root.addView(shell, new FrameLayout.LayoutParams(-1, -1));

        container = new FrameLayout(this);
        container.setBackgroundColor(0xFF050B14);
        container.setVisibility(View.GONE);
        FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(-1, -1);
        clp.topMargin = (int) dp(48);
        root.addView(container, clp);

        orb = buildOrb();
        orb.setVisibility(View.GONE);
        root.addView(orb, new FrameLayout.LayoutParams((int) dp(56), (int) dp(56)));

        setContentView(root);
        immersive();
        initOta();
        shell.loadUrl("https://" + HOST + "/index.html");
    }

    /* ---------------- OTA storage & boot health ---------------- */
    File otaRoot() { return new File(getFilesDir(), "ota"); }
    File otaBundlesDir() { return new File(otaRoot(), "bundles"); }
    File otaStateFile() { return new File(otaRoot(), "state.properties"); }
    File otaPendingFile() { return new File(otaRoot(), "pending.txt"); }

    void initOta() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            apkVersionCode = pi.versionCode;
        } catch (Exception ignored) {
            apkVersionCode = 0;
        }

        Properties p = loadOtaProps();
        int storedApkCode = 0;
        try { storedApkCode = Integer.parseInt(p.getProperty("apkVersionCode", "0")); } catch (Exception ignored) {}

        // If a newer APK was installed, clear stale OTA state so fresh APK assets win
        if (storedApkCode > 0 && apkVersionCode > storedApkCode) {
            clearOtaState();
            return;
        }

        String curId = p.getProperty("activeId", "");
        String prevId = p.getProperty("previousId", "");

        // Automatic rollback if previous OTA activation never confirmed healthy boot
        if (otaPendingFile().exists()) {
            otaPendingFile().delete();
            if (!curId.isEmpty()) deleteRecursive(new File(otaBundlesDir(), curId));
            curId = prevId;
            prevId = "";
            p.setProperty("activeId", curId);
            p.setProperty("previousId", "");
            if (curId.isEmpty()) {
                p.setProperty("version", "");
                p.setProperty("source", "builtin");
            }
            saveOtaProps(p);
        }

        if (!curId.isEmpty()) {
            File dir = new File(otaBundlesDir(), curId);
            if (dir.isDirectory() && new File(dir, "index.html").isFile()) {
                activeOtaDir = dir;
                activeOtaId = curId;
                activeOtaVersion = p.getProperty("version", "");
                activeOtaSource = p.getProperty("source", "ota");
                previousOtaId = prevId;
                return;
            }
        }
        activeOtaDir = null;
        activeOtaId = "";
        activeOtaVersion = "";
        activeOtaSource = "builtin";
        previousOtaId = "";
    }

    Properties loadOtaProps() {
        Properties p = new Properties();
        File f = otaStateFile();
        if (f.isFile()) {
            try (FileInputStream in = new FileInputStream(f)) { p.load(in); } catch (Exception ignored) {}
        }
        return p;
    }

    void saveOtaProps(Properties p) {
        try {
            otaRoot().mkdirs();
            try (FileOutputStream out = new FileOutputStream(otaStateFile())) {
                p.store(out, "EFB OTA State");
            }
        } catch (Exception ignored) {}
    }

    void clearOtaState() {
        activeOtaDir = null;
        activeOtaId = "";
        activeOtaVersion = "";
        activeOtaSource = "builtin";
        previousOtaId = "";
        deleteRecursive(otaRoot());
    }

    static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) deleteRecursive(k);
            }
        }
        f.delete();
    }

    static boolean isWhitelistedOtaPath(String rel) {
        if (rel == null || rel.isEmpty()) return false;
        String norm = rel.replace('\\', '/');
        while (norm.startsWith("/")) norm = norm.substring(1);
        if (norm.contains("..") || norm.contains(":")) return false;
        String lower = norm.toLowerCase();
        for (String top : OTA_WHITELIST) {
            if (lower.equals(top) || lower.startsWith(top + "/")) return true;
        }
        return false;
    }

    static HttpURLConnection openFollowingRedirects(String urlString, int connectMs, int readMs) throws Exception {
        String current = urlString;
        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(current).openConnection();
            conn.setRequestMethod("GET");
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(connectMs);
            conn.setReadTimeout(readMs);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) VirtualEFB/" + NATIVE_VERSION);
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) throw new Exception("Empty redirect location");
                current = new URL(new URL(current), loc).toString();
                continue;
            }
            return conn;
        }
        throw new Exception("Too many redirects");
    }

    void emitOtaProgress(final String status, final int pct, final String message) {
        final String js = "window.onOtaProgress && window.onOtaProgress({"
            + "\"status\":\"" + jsonEsc(status) + "\","
            + "\"pct\":" + pct + ","
            + "\"message\":\"" + jsonEsc(message) + "\"})";
        runOnUiThread(() -> {
            if (shell != null) shell.evaluateJavascript(js, null);
        });
    }

    static String jsonEsc(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\r", "").replace("\n", " ");
    }

    static String bytesToHex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte v : b) sb.append(String.format("%02x", v & 0xff));
        return sb.toString();
    }

    void immersive() {
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) immersive();
    }

    /* ---------------- floating native home button ---------------- */
    FrameLayout buildOrb() {
        FrameLayout f = new FrameLayout(this);
        GradientDrawable ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setColor(0xB3101A2A);
        ring.setStroke((int) dp(2), 0xCC9FB4CC);
        f.setBackground(ring);
        View core = new View(this);
        GradientDrawable c = new GradientDrawable();
        c.setShape(GradientDrawable.OVAL);
        c.setColor(0xE6E8F1FA);
        core.setBackground(c);
        FrameLayout.LayoutParams cl = new FrameLayout.LayoutParams((int) dp(24), (int) dp(24));
        cl.gravity = android.view.Gravity.CENTER;
        f.addView(core, cl);
        f.setElevation(dp(8));

        final float slop = dp(8);
        f.setOnTouchListener(new View.OnTouchListener() {
            float dx, dy, sx, sy;
            boolean moved;
            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        sx = e.getRawX(); sy = e.getRawY();
                        dx = v.getX() - sx; dy = v.getY() - sy;
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        if (Math.abs(e.getRawX() - sx) > slop || Math.abs(e.getRawY() - sy) > slop) moved = true;
                        if (moved) {
                            float nx = Math.max(0, Math.min(root.getWidth() - v.getWidth(), e.getRawX() + dx));
                            float ny = Math.max(0, Math.min(root.getHeight() - v.getHeight(), e.getRawY() + dy));
                            v.setX(nx); v.setY(ny);
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!moved) goHomeFromNative();
                        return true;
                }
                return false;
            }
        });
        return f;
    }

    void goHomeFromNative() {
        shell.evaluateJavascript("window.efbGoHome && window.efbGoHome()", null);
    }

    void placeOrbOnce() {
        if (orbPlaced) return;
        orbPlaced = true;
        orb.setX(root.getWidth() - dp(56) - dp(20));
        orb.setY(root.getHeight() - dp(56) - dp(24));
    }

    /* ---------------- web views ---------------- */
    WebView makeWebView(final boolean isShell) {
        final WebView wv = new WebView(this);
        wv.setBackgroundColor(0xFF050B14);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        // Only the EFB's own pages may talk to the PC over plain http (checklists); websites stay strict.
        s.setMixedContentMode(isShell ? WebSettings.MIXED_CONTENT_ALWAYS_ALLOW : WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportMultipleWindows(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setGeolocationEnabled(true);
        // Look like regular mobile Chrome (not an embedded "wv" WebView) so sites and Cloudflare are happy.
        String ua = s.getUserAgentString().replace("; wv", "").replace("Version/4.0 ", "");
        s.setUserAgentString(ua);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (HOST.equals(u.getHost())) return serveAsset(u);
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                String sch = u.getScheme() == null ? "" : u.getScheme();
                if (sch.equals("http") || sch.equals("https")) {
                    if (view == shell && !HOST.equals(u.getHost())) { openExternal(u.toString()); return true; }
                    return false;
                }
                if (sch.equals("about") || sch.equals("blob") || sch.equals("data")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                cb.invoke(origin, true, false);
            }
            @Override
            public void onPermissionRequest(PermissionRequest r) { r.grant(r.getResources()); }
            @Override
            public boolean onJsAlert(WebView v, String url, String msg, final JsResult r) {
                new AlertDialog.Builder(MainActivity.this).setMessage(msg)
                    .setPositiveButton("OK", (d, w) -> r.confirm())
                    .setOnCancelListener(d -> r.cancel()).show();
                return true;
            }
            @Override
            public boolean onJsConfirm(WebView v, String url, String msg, final JsResult r) {
                new AlertDialog.Builder(MainActivity.this).setMessage(msg)
                    .setPositiveButton("OK", (d, w) -> r.confirm())
                    .setNegativeButton("Cancel", (d, w) -> r.cancel())
                    .setOnCancelListener(d -> r.cancel()).show();
                return true;
            }
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                }
                fileUploadCallback = filePathCallback;
                try {
                    Intent intent = fileChooserParams.createIntent();
                    startActivityForResult(intent, FILE_CHOOSER_REQ);
                    return true;
                } catch (Exception e) {
                    fileUploadCallback = null;
                    return false;
                }
            }
        });

        wv.setDownloadListener((url, ua2, cd, mime, len) -> {
            try {
                DownloadManager.Request rq = new DownloadManager.Request(Uri.parse(url));
                rq.setMimeType(mime);
                rq.addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url));
                rq.addRequestHeader("User-Agent", ua2);
                rq.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                rq.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, URLUtil.guessFileName(url, cd, mime));
                ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(rq);
            } catch (Exception ignored) {}
        });
        return wv;
    }

    WebResourceResponse serveAsset(Uri u) {
        String path = u.getPath() == null ? "" : u.getPath();
        while (path.startsWith("/")) path = path.substring(1);
        if (path.isEmpty()) path = "index.html";
        if (path.contains("..")) {
            Map<String, String> h = new HashMap<>();
            return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", h,
                new java.io.ByteArrayInputStream("Forbidden".getBytes()));
        }
        File otaDir = activeOtaDir;
        if (otaDir != null) {
            try {
                File candidate = new File(otaDir, path);
                String rootCanon = otaDir.getCanonicalPath() + File.separator;
                if (candidate.isFile() && candidate.getCanonicalPath().startsWith(rootCanon)) {
                    return new WebResourceResponse(mimeFor(path), "utf-8", new FileInputStream(candidate));
                }
            } catch (Exception ignored) {}
        }
        try {
            InputStream in = getAssets().open(path);
            return new WebResourceResponse(mimeFor(path), "utf-8", in);
        } catch (Exception e) {
            Map<String, String> h = new HashMap<>();
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", h,
                new java.io.ByteArrayInputStream("Not Found".getBytes()));
        }
    }

    static String mimeFor(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html") || p.endsWith(".htm")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "application/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".webmanifest")) return "application/manifest+json";
        if (p.endsWith(".wasm")) return "application/wasm";
        String ext = MimeTypeMap.getFileExtensionFromUrl(path);
        String m = ext == null ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return m == null ? "application/octet-stream" : m;
    }

    void openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(i);
        } catch (Exception ignored) {}
    }

    void showApp(String id) {
        activeId = id;
        for (Map.Entry<String, WebView> en : apps.entrySet()) {
            en.getValue().setVisibility(en.getKey().equals(id) ? View.VISIBLE : View.GONE);
        }
        container.setVisibility(View.VISIBLE);
    }

    void hideApps() {
        activeId = null;
        container.setVisibility(View.GONE);
    }

    /* ---------------- JS bridge (window.EFBNative) ---------------- */
    class Bridge {
        @JavascriptInterface public int version() { return NATIVE_VERSION; }

        @JavascriptInterface
        public String otaInfo() {
            return "{"
                + "\"nativeVersion\":" + NATIVE_VERSION + ","
                + "\"apkVersionCode\":" + apkVersionCode + ","
                + "\"isOtaActive\":" + (activeOtaDir != null ? "true" : "false") + ","
                + "\"activeVersion\":\"" + jsonEsc(activeOtaVersion) + "\","
                + "\"activeSource\":\"" + jsonEsc(activeOtaSource) + "\""
                + "}";
        }

        @JavascriptInterface
        public void confirmOtaBoot() {
            try {
                if (otaPendingFile().exists()) otaPendingFile().delete();
                File bdir = otaBundlesDir();
                if (bdir.isDirectory()) {
                    File[] kids = bdir.listFiles();
                    if (kids != null) {
                        for (File k : kids) {
                            String name = k.getName();
                            if (!name.equals(activeOtaId) && !name.equals(previousOtaId)) {
                                deleteRecursive(k);
                            }
                        }
                    }
                }
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void otaRollback() {
            clearOtaState();
            reloadShell();
        }

        @JavascriptInterface
        public void reloadShell() {
            runOnUiThread(() -> {
                for (WebView w : apps.values()) {
                    container.removeView(w);
                    w.destroy();
                }
                apps.clear();
                hideApps();
                orb.setVisibility(View.GONE);
                shell.clearCache(true);
                shell.loadUrl("https://" + HOST + "/index.html");
            });
        }

        @JavascriptInterface
        public void otaInstallZip(final String zipUrl, final String expectedSha256, final String ver, final String source) {
            if (otaInstalling) {
                emitOtaProgress("error", 0, "Update already in progress");
                return;
            }
            otaInstalling = true;
            new Thread(() -> {
                File tmpZip = new File(otaRoot(), "download.zip");
                File stageDir = new File(otaRoot(), "staging");
                try {
                    otaRoot().mkdirs();
                    otaBundlesDir().mkdirs();
                    deleteRecursive(stageDir);
                    if (tmpZip.exists()) tmpZip.delete();

                    emitOtaProgress("downloading", 10, "Downloading update bundle...");
                    HttpURLConnection conn = openFollowingRedirects(zipUrl, 12000, 30000);
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        conn.disconnect();
                        throw new Exception("Download failed (HTTP " + code + ")");
                    }
                    long totalLen = conn.getContentLength();
                    MessageDigest sha = MessageDigest.getInstance("SHA-256");
                    long downloaded = 0;
                    try (InputStream in = conn.getInputStream();
                         FileOutputStream fos = new FileOutputStream(tmpZip)) {
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            fos.write(buf, 0, n);
                            sha.update(buf, 0, n);
                            downloaded += n;
                            if (downloaded > 32 * 1024 * 1024) throw new Exception("Bundle exceeds 32 MB limit");
                            if (totalLen > 0) {
                                int pct = 10 + (int) ((downloaded * 55) / totalLen);
                                emitOtaProgress("downloading", Math.min(65, pct), "Downloading... " + (downloaded / 1024) + " KB");
                            }
                        }
                    } finally {
                        conn.disconnect();
                    }

                    emitOtaProgress("verifying", 70, "Verifying SHA-256 checksum...");
                    String actualSha = bytesToHex(sha.digest());
                    if (expectedSha256 != null && !expectedSha256.isEmpty() && !actualSha.equalsIgnoreCase(expectedSha256.trim())) {
                        throw new Exception("SHA-256 checksum mismatch");
                    }

                    emitOtaProgress("extracting", 80, "Extracting web bundle...");
                    stageDir.mkdirs();
                    String stageCanon = stageDir.getCanonicalPath() + File.separator;
                    int count = 0;
                    try (ZipInputStream zis = new ZipInputStream(new FileInputStream(tmpZip))) {
                        ZipEntry entry;
                        byte[] buf = new byte[16384];
                        while ((entry = zis.getNextEntry()) != null) {
                            if (entry.isDirectory()) continue;
                            String rel = entry.getName().replace('\\', '/');
                            while (rel.startsWith("/")) rel = rel.substring(1);
                            if (!isWhitelistedOtaPath(rel)) continue;
                            File outFile = new File(stageDir, rel);
                            if (!outFile.getCanonicalPath().startsWith(stageCanon)) {
                                throw new Exception("Unsafe zip entry: " + rel);
                            }
                            File parent = outFile.getParentFile();
                            if (parent != null) parent.mkdirs();
                            try (FileOutputStream fos = new FileOutputStream(outFile)) {
                                int n;
                                while ((n = zis.read(buf)) > 0) fos.write(buf, 0, n);
                            }
                            count++;
                        }
                    }

                    if (count == 0 || !new File(stageDir, "index.html").isFile()) {
                        throw new Exception("Bundle missing index.html");
                    }

                    String safeVer = (ver == null ? "ota" : ver).replaceAll("[^A-Za-z0-9._-]", "_");
                    String newId = safeVer + "-" + System.currentTimeMillis();
                    File finalDir = new File(otaBundlesDir(), newId);
                    if (!stageDir.renameTo(finalDir)) {
                        throw new Exception("Failed to promote staging directory");
                    }

                    // Write pending boot flag before switching active pointer
                    try (FileOutputStream pf = new FileOutputStream(otaPendingFile())) {
                        pf.write(newId.getBytes("UTF-8"));
                    }

                    Properties p = new Properties();
                    p.setProperty("activeId", newId);
                    p.setProperty("previousId", activeOtaId == null ? "" : activeOtaId);
                    p.setProperty("version", ver == null ? "" : ver);
                    p.setProperty("source", source == null ? "ota" : source);
                    p.setProperty("apkVersionCode", String.valueOf(apkVersionCode));
                    saveOtaProps(p);

                    previousOtaId = activeOtaId;
                    activeOtaId = newId;
                    activeOtaDir = finalDir;
                    activeOtaVersion = ver == null ? "" : ver;
                    activeOtaSource = source == null ? "ota" : source;

                    emitOtaProgress("ready", 100, "Updated to v" + activeOtaVersion + " (" + count + " files)");
                } catch (Exception ex) {
                    deleteRecursive(stageDir);
                    emitOtaProgress("error", 0, ex.getMessage() == null ? "Update failed" : ex.getMessage());
                } finally {
                    if (tmpZip.exists()) tmpZip.delete();
                    otaInstalling = false;
                }
            }).start();
        }

        @JavascriptInterface
        public void openApp(final String id, final String url, final int topPx) {
            runOnUiThread(() -> {
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) container.getLayoutParams();
                lp.topMargin = topPx;
                container.setLayoutParams(lp);
                WebView w = apps.get(id);
                if (w == null) {
                    w = makeWebView(false);
                    apps.put(id, w);
                    container.addView(w, new FrameLayout.LayoutParams(-1, -1));
                    w.loadUrl(url);
                }
                showApp(id);
                placeOrbOnce();
                orb.setVisibility(View.VISIBLE);
            });
        }

        @JavascriptInterface
        public void hideApps() {
            runOnUiThread(() -> { MainActivity.this.hideApps(); orb.setVisibility(View.GONE); });
        }

        @JavascriptInterface
        public void setOrb(final boolean visible) {
            runOnUiThread(() -> {
                if (visible) placeOrbOnce();
                orb.setVisibility(visible ? View.VISIBLE : View.GONE);
            });
        }

        @JavascriptInterface
        public void closeApp(final String id) {
            runOnUiThread(() -> {
                WebView w = apps.remove(id);
                if (w != null) { container.removeView(w); w.destroy(); }
                if (id.equals(activeId)) MainActivity.this.hideApps();
            });
        }

        @JavascriptInterface
        public void reloadApp(final String id) {
            runOnUiThread(() -> { WebView w = apps.get(id); if (w != null) w.reload(); });
        }

        @JavascriptInterface
        public String currentUrl(final String id) {
            WebView w = apps.get(id);
            return w == null ? "" : String.valueOf(w.getUrl());
        }

        @JavascriptInterface
        public void openExternal(final String url) {
            runOnUiThread(() -> MainActivity.this.openExternal(url));
        }

        @JavascriptInterface
        public void keepAwake(final boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public String fetchUrl(final String urlString) {
            try {
                HttpURLConnection conn = openFollowingRedirects(urlString, 8000, 8000);
                try {
                    if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 400) {
                        InputStream in = conn.getInputStream();
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        byte[] buffer = new byte[8192];
                        int len;
                        while ((len = in.read(buffer)) > 0) {
                            out.write(buffer, 0, len);
                        }
                        in.close();
                        return new String(out.toByteArray(), "UTF-8");
                    }
                } finally {
                    conn.disconnect();
                }
            } catch (Exception ignored) {}
            return "";
        }

        @JavascriptInterface
        public void discoverSimPcAsync() {
            new Thread(() -> {
                String foundIp = "";
                try {
                    List<String> prefixes = new ArrayList<>();
                    List<String> selfIps = new ArrayList<>();
                    Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
                    while (ifaces != null && ifaces.hasMoreElements()) {
                        NetworkInterface nif = ifaces.nextElement();
                        if (!nif.isUp() || nif.isLoopback()) continue;
                        Enumeration<InetAddress> addrs = nif.getInetAddresses();
                        while (addrs.hasMoreElements()) {
                            InetAddress addr = addrs.nextElement();
                            if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && addr.isSiteLocalAddress()) {
                                String ip = addr.getHostAddress();
                                selfIps.add(ip);
                                int lastDot = ip.lastIndexOf('.');
                                if (lastDot > 0) {
                                    String pfx = ip.substring(0, lastDot + 1);
                                    if (!prefixes.contains(pfx)) prefixes.add(pfx);
                                }
                            }
                        }
                    }

                    final AtomicReference<String> best8088 = new AtomicReference<>(null);
                    final AtomicReference<String> bestOther = new AtomicReference<>(null);
                    final int[] ports = new int[] { 8088, 8085, 8083 };

                    for (final String pfx : prefixes) {
                        if (best8088.get() != null) break;
                        ExecutorService pool = Executors.newFixedThreadPool(32);
                        for (int host = 1; host <= 254; host++) {
                            final String candidate = pfx + host;
                            if (selfIps.contains(candidate)) continue;
                            pool.submit(() -> {
                                if (best8088.get() != null) return;
                                for (int port : ports) {
                                    if (best8088.get() != null) return;
                                    try (Socket s = new Socket()) {
                                        s.connect(new InetSocketAddress(candidate, port), 320);
                                        if (port == 8088) {
                                            best8088.compareAndSet(null, candidate);
                                            return;
                                        } else {
                                            bestOther.compareAndSet(null, candidate);
                                        }
                                    } catch (Exception ignored) {}
                                }
                            });
                        }
                        pool.shutdown();
                        pool.awaitTermination(3500, TimeUnit.MILLISECONDS);
                        pool.shutdownNow();
                    }
                    if (best8088.get() != null) foundIp = best8088.get();
                    else if (bestOther.get() != null) foundIp = bestOther.get();
                } catch (Exception ignored) {}

                final String jsIp = jsonEsc(foundIp);
                runOnUiThread(() -> {
                    if (shell != null) {
                        shell.evaluateJavascript("window.__onPcDiscovered && window.__onPcDiscovered(\"" + jsIp + "\")", null);
                    }
                });
            }).start();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQ) {
            if (fileUploadCallback != null) {
                Uri[] results = null;
                if (resultCode == Activity.RESULT_OK && data != null) {
                    if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        results = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            results[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    }
                }
                fileUploadCallback.onReceiveValue(results);
                fileUploadCallback = null;
            }
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    public void onBackPressed() {
        if (activeId != null) {
            WebView w = apps.get(activeId);
            if (w != null && w.canGoBack()) { w.goBack(); return; }
            goHomeFromNative();
            return;
        }
        shell.evaluateJavascript("(function(){var d=document.querySelector('dialog[open]');if(d){d.close();return 1;}return 0;})()",
            value -> { if (!"1".equals(value)) moveTaskToBack(true); });
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        CookieManager.getInstance().flush();
        super.onDestroy();
    }
}

package com.example.guidecases;

import android.app.Activity;
import android.app.RecoverableSecurityException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.UriPermission;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Log;
import android.util.SparseArray;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 指导性案例库 WebView 文件桥。
 *
 * 前端约定：
 *   GCFile.saveText(name, text, mime, callbackId)
 *   GCFile.saveBase64(name, base64, mime, callbackId)
 *   GCFile.saveUrl(url, name, mime, callbackId)
 *   GCFile.openFile(target, mime, name, callbackId)
 *   GCFile.deleteFile(target, name, callbackId)
 *   GCFile.listFiles(callbackId)
 *   GCFile.requestStoragePermission(callbackId)
 *
 * 成功回调：{ok:true, uri, path, name, size, mime, deleted}
 * 失败回调：{ok:false, msg, code}
 */
public class GCNativeFileBridge {
    private static final String TAG = "GCFileBridge";
    private static final String DOWNLOAD_DIR = "指导性案例库";
    private static final int REQ_STORAGE = 4301;
    private static final int REQ_DELETE_BASE = 4400;

    private final Activity activity;
    private final WebView webView;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SparseArray<String> deleteCallbacks = new SparseArray<>();
    private int deleteRequestSeq = REQ_DELETE_BASE;
    private String storagePermissionCallback;

    public GCNativeFileBridge(@NonNull Activity activity, @NonNull WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    public void attach() {
        webView.addJavascriptInterface(this, "GCFile");
    }

    public String authority() {
        return activity.getPackageName() + ".fileprovider";
    }

    /* ---------------- JS 接口 ---------------- */

    @JavascriptInterface
    public void saveText(final String name, final String text, final String mime, final String callbackId) {
        io.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    ensureWritePermission(callbackId);
                    byte[] bytes = (text == null ? "" : text).getBytes(StandardCharsets.UTF_8);
                    JSONObject result = saveBytes(sanitizeName(name), bytes, mime, null);
                    success(callbackId, result);
                } catch (Exception e) {
                    fail(callbackId, e, "保存文本失败");
                }
            }
        });
    }

    @JavascriptInterface
    public void saveBase64(final String name, final String base64, final String mime, final String callbackId) {
        io.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    ensureWritePermission(callbackId);
                    String raw = base64 == null ? "" : base64.trim();
                    int comma = raw.indexOf(',');
                    if (raw.startsWith("data:") && comma >= 0) raw = raw.substring(comma + 1);
                    byte[] bytes = android.util.Base64.decode(raw, android.util.Base64.DEFAULT);
                    JSONObject result = saveBytes(sanitizeName(name), bytes, mime, null);
                    success(callbackId, result);
                } catch (Exception e) {
                    fail(callbackId, e, "保存文件失败");
                }
            }
        });
    }

    @JavascriptInterface
    public void saveUrl(final String url, final String name, final String mime, final String callbackId) {
        io.execute(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection connection = null;
                try {
                    ensureWritePermission(callbackId);
                    String displayName = sanitizeName(name);
                    if (displayName == null || displayName.length() == 0) {
                        displayName = URLUtil.guessFileName(url, null, mime);
                    }
                    displayName = ensureExtension(displayName, mime);

                    RemoteSource source = openRemoteSource(url);
                    long size = source.size;
                    if (size <= 0) size = -1;

                    JSONObject result = saveStream(displayName, mime, size, source.input, null);
                    success(callbackId, result);
                } catch (Exception e) {
                    fail(callbackId, e, "下载文件失败");
                } finally {
                    if (connection != null) connection.disconnect();
                }
            }
        });
    }

    @JavascriptInterface
    public void downloadUrl(String url, String name, String mime) {
        saveUrl(url, name, mime, null);
    }

    @JavascriptInterface
    public void openFile(final String target, final String mime, final String name, final String callbackId) {
        io.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    final ResolvedFile resolved = resolveTarget(target, name, mime);
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                Uri uri = resolved.uri;
                                String finalMime = resolved.mime;
                                if (finalMime == null || finalMime.length() == 0) {
                                    finalMime = activity.getContentResolver().getType(uri);
                                }
                                if (finalMime == null) finalMime = guessMime(name);

                                Intent intent = new Intent(Intent.ACTION_VIEW);
                                intent.setDataAndType(uri, finalMime);
                                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                        | Intent.FLAG_ACTIVITY_NEW_TASK);
                                activity.startActivity(intent);
                                success(callbackId, new JSONObject().put("uri", uri.toString())
                                        .put("name", resolved.displayName));
                            } catch (Exception e) {
                                fail(callbackId, e, "没有可打开该文件的应用，或文件已被删除");
                            }
                        }
                    });
                } catch (Exception e) {
                    fail(callbackId, e, "打开文件失败");
                }
            }
        });
    }

    @JavascriptInterface
    public void deleteFile(final String target, final String name, final String callbackId) {
        io.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    ResolvedFile resolved = resolveTarget(target, name, null);

                    if (resolved.file != null && resolved.file.exists()) {
                        // 应用私有目录、缓存目录或旧版公共下载目录中的文件。
                        boolean deleted = resolved.file.delete();
                        if (!deleted) {
                            throw new IOException("文件删除失败，可能被其他应用占用或权限不足");
                        }
                        success(callbackId, new JSONObject()
                                .put("deleted", true)
                                .put("path", resolved.file.getAbsolutePath())
                                .put("name", resolved.displayName));
                        return;
                    }

                    if (resolved.uri != null && "content".equals(resolved.uri.getScheme())) {
                        ContentResolver resolver = activity.getContentResolver();
                        int rows = resolver.delete(resolved.uri, null, null);
                        if (rows > 0) {
                            success(callbackId, new JSONObject()
                                    .put("deleted", true)
                                    .put("uri", resolved.uri.toString())
                                    .put("name", resolved.displayName));
                            return;
                        }

                        // 找不到 MediaStore 记录时，不把“内置只读资源”误报为已删除。
                        if (isBuiltinAssetTarget(target)) {
                            success(callbackId, new JSONObject()
                                    .put("deleted", false)
                                    .put("code", "BUILTIN_ASSET")
                                    .put("msg", "这是应用内置文件，不能直接删除；已下载的副本可在下载目录中删除"));
                            return;
                        }
                        success(callbackId, new JSONObject()
                                .put("deleted", false)
                                .put("code", "NOT_FOUND")
                                .put("msg", "未找到可删除的本机文件"));
                        return;
                    }

                    success(callbackId, new JSONObject()
                            .put("deleted", false)
                            .put("code", "NOT_FOUND")
                            .put("msg", "未找到可删除的本机文件"));
                } catch (SecurityException e) {
                    handleDeleteSecurityException(e, callbackId);
                } catch (Exception e) {
                    fail(callbackId, e, "删除文件失败");
                }
            }
        });
    }

    @JavascriptInterface
    public void listFiles(final String callbackId) {
        io.execute(new Runnable() {
            @Override
            public void run() {
                JSONArray files = new JSONArray();
                try {
                    JSONArray systemFiles;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        systemFiles = queryMediaStoreDownloads();
                    } else {
                        systemFiles = queryLegacyDownloads();
                    }
                    appendJson(files, systemFiles);
                    appendJson(files, queryAppDownloads());
                    success(callbackId, new JSONObject().put("files", files));
                } catch (Exception e) {
                    fail(callbackId, e, "读取下载目录失败");
                }
            }
        });
    }

    @JavascriptInterface
    public void requestStoragePermission(final String callbackId) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (hasWritePermission()) {
                    success(callbackId, new JSONObject().put("granted", true));
                    return;
                }
                storagePermissionCallback = callbackId;
                ActivityCompat.requestPermissions(activity,
                        new String[]{android.Manifest.permission.WRITE_EXTERNAL_STORAGE},
                        REQ_STORAGE);
            }
        });
    }

    /* ---------------- Activity 回调 ---------------- */

    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions,
                                           @NonNull int[] grantResults) {
        if (requestCode != REQ_STORAGE || storagePermissionCallback == null) return;
        String callbackId = storagePermissionCallback;
        storagePermissionCallback = null;
        boolean granted = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (granted) {
            success(callbackId, new JSONObject().put("granted", true));
        } else {
            fail(callbackId, "NEED_STORAGE_PERMISSION", "需要存储权限才能写入下载目录");
        }
    }

    public void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode < REQ_DELETE_BASE) return;
        String callbackId = deleteCallbacks.get(requestCode);
        if (callbackId == null) return;
        deleteCallbacks.delete(requestCode);
        if (resultCode == Activity.RESULT_OK) {
            success(callbackId, new JSONObject().put("deleted", true).put("confirmed", true));
        } else {
            fail(callbackId, "DELETE_CANCELLED", "已取消系统删除确认");
        }
    }

    /* ---------------- 文件写入 ---------------- */

    private JSONObject saveBytes(String name, byte[] bytes, String mime, String ignored) throws Exception {
        InputStream in = new java.io.ByteArrayInputStream(bytes);
        try {
            return saveStream(name, mime, bytes.length, in, null);
        } finally {
            in.close();
        }
    }

    private JSONObject saveStream(String displayName, String mime, long size,
                                 InputStream input, String ignored) throws Exception {
        if (displayName == null || displayName.length() == 0) {
            displayName = "指导性案例导出_" + System.currentTimeMillis();
        }
        if (mime == null || mime.length() == 0) mime = guessMime(displayName);
        displayName = ensureExtension(displayName, mime);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, displayName);
            values.put(MediaStore.Downloads.MIME_TYPE, mime);
            values.put(MediaStore.Downloads.RELATIVE_PATH,
                    Environment.DIRECTORY_DOWNLOADS + "/" + DOWNLOAD_DIR + "/");
            values.put(MediaStore.Downloads.IS_PENDING, 1);

            ContentResolver resolver = activity.getContentResolver();
            Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("系统下载目录创建失败");

            OutputStream out = null;
            try {
                out = resolver.openOutputStream(uri);
                if (out == null) throw new IOException("无法写入下载目录");
                copy(input, out);
                out.flush();
            } finally {
                if (out != null) try { out.close(); } catch (Exception ignore) {}
            }

            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(uri, done, null, null);

            return fileInfoFromMediaUri(uri, displayName, mime, size);
        }

        File dir = new File(Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_DOWNLOADS), DOWNLOAD_DIR);
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("创建下载目录失败");
        File file = uniqueFile(dir, displayName);
        FileOutputStream out = new FileOutputStream(file);
        try {
            copy(input, out);
            out.flush();
        } finally {
            out.close();
        }
        Uri uri = FileProvider.getUriForFile(activity, authority(), file);
        return new JSONObject()
                .put("ok", true)
                .put("uri", uri.toString())
                .put("path", file.getAbsolutePath())
                .put("name", file.getName())
                .put("size", file.length())
                .put("mime", mime);
    }

    private JSONObject fileInfoFromMediaUri(Uri uri, String fallbackName, String mime, long size)
            throws Exception {
        JSONObject result = new JSONObject();
        result.put("uri", uri.toString());
        result.put("name", fallbackName);
        result.put("mime", mime);
        result.put("size", size > 0 ? size : 0);

        Cursor cursor = null;
        try {
            cursor = activity.getContentResolver().query(uri, new String[]{
                    MediaStore.Downloads.DISPLAY_NAME,
                    MediaStore.Downloads.SIZE,
                    MediaStore.Downloads.MIME_TYPE,
                    MediaStore.MediaColumns.DATA
            }, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                putCursorString(result, cursor, MediaStore.Downloads.DISPLAY_NAME, "name");
                putCursorLong(result, cursor, MediaStore.Downloads.SIZE, "size");
                putCursorString(result, cursor, MediaStore.Downloads.MIME_TYPE, "mime");
                putCursorString(result, cursor, MediaStore.MediaColumns.DATA, "path");
            }
        } finally {
            if (cursor != null) cursor.close();
        }
        if (!result.has("path") || result.optString("path").length() == 0) {
            result.put("path", uri.toString());
        }
        return result;
    }

    private void putCursorString(JSONObject json, Cursor cursor, String column, String key) {
        int index = cursor.getColumnIndex(column);
        if (index >= 0 && !cursor.isNull(index)) {
            try { json.put(key, cursor.getString(index)); } catch (Exception ignore) {}
        }
    }

    private void putCursorLong(JSONObject json, Cursor cursor, String column, String key) {
        int index = cursor.getColumnIndex(column);
        if (index >= 0 && !cursor.isNull(index)) {
            try { json.put(key, cursor.getLong(index)); } catch (Exception ignore) {}
        }
    }

    private File uniqueFile(File dir, String name) {
        String base = name, ext = "";
        int dot = name.lastIndexOf('.');
        if (dot > 0) {
            base = name.substring(0, dot);
            ext = name.substring(dot);
        }
        File file = new File(dir, name);
        int i = 1;
        while (file.exists()) {
            file = new File(dir, base + " (" + i + ")" + ext);
            i++;
        }
        return file;
    }

    /* ---------------- 远程/内置资源 ---------------- */

    private RemoteSource openRemoteSource(String urlText) throws Exception {
        URL url = new URL(urlText);
        String protocol = url.getProtocol();

        if ("file".equalsIgnoreCase(protocol)) {
            File file = new File(url.getPath());
            return new RemoteSource(new FileInputStream(file), file.length());
        }

        if ("android_asset".equalsIgnoreCase(protocol) || isLocalCapacitorAsset(url)) {
            String path = url.getPath();
            if (path == null) path = "";
            if (path.startsWith("/")) path = path.substring(1);
            String[] candidates = new String[]{
                    "public/" + path,
                    "assets/public/" + path,
                    path
            };
            for (String assetPath : candidates) {
                try {
                    InputStream in = activity.getAssets().open(assetPath);
                    return new RemoteSource(in, -1);
                } catch (Exception ignore) {
                    // 尝试下一个候选路径
                }
            }
            throw new FileNotFoundException("内置文件不存在：" + path);
        }

        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setConnectTimeout(20000);
        connection.setReadTimeout(60000);
        connection.setInstanceFollowRedirects(true);
        connection.setRequestProperty("User-Agent", "GuideCasesAndroid/1.4");
        int code = connection.getResponseCode();
        if (code < 200 || code >= 300) {
            throw new IOException("HTTP " + code);
        }
        long length = connection.getContentLengthLong();
        return new RemoteSource(connection.getInputStream(), length);
    }

    private boolean isLocalCapacitorAsset(URL url) {
        String host = url.getHost();
        if (host == null) return false;
        return "localhost".equalsIgnoreCase(host)
                || "127.0.0.1".equals(host)
                || "0.0.0.0".equals(host);
    }

    private static class RemoteSource {
        final InputStream input;
        final long size;

        RemoteSource(InputStream input, long size) {
            this.input = input;
            this.size = size;
        }
    }

    /* ---------------- 打开/删除定位 ---------------- */

    private ResolvedFile resolveTarget(String target, String fallbackName, String mime)
            throws Exception {
        String name = fallbackName;
        if (name == null || name.length() == 0) name = target;

        if (target != null && target.startsWith("content://")) {
            Uri uri = Uri.parse(target);
            return new ResolvedFile(uri, null, name, mime);
        }

        if (target != null && (target.startsWith("file://") || target.startsWith("/"))) {
            File file = target.startsWith("file://") ? new File(Uri.parse(target).getPath()) : new File(target);
            if (file.exists()) {
                Uri uri = FileProvider.getUriForFile(activity, authority(), file);
                return new ResolvedFile(uri, file, file.getName(), mime);
            }
        }

        if (isBuiltinAssetTarget(target)) {
            File cacheFile = copyAssetToCache(target, name);
            Uri uri = FileProvider.getUriForFile(activity, authority(), cacheFile);
            return new ResolvedFile(uri, cacheFile, cacheFile.getName(), mime);
        }

        // 只传文件名时，在系统下载目录和应用下载目录中查找。
        String displayName = sanitizeName(name);
        Uri mediaUri = findDownloadMediaUri(displayName);
        if (mediaUri != null) {
            return new ResolvedFile(mediaUri, null, displayName, mime);
        }

        File legacy = new File(new File(Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_DOWNLOADS), DOWNLOAD_DIR), displayName);
        if (legacy.exists()) {
            Uri uri = FileProvider.getUriForFile(activity, authority(), legacy);
            return new ResolvedFile(uri, legacy, displayName, mime);
        }

        File appDownload = new File(activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS),
                displayName);
        if (appDownload.exists()) {
            Uri uri = FileProvider.getUriForFile(activity, authority(), appDownload);
            return new ResolvedFile(uri, appDownload, displayName, mime);
        }

        // 最后把 target 当作 content/file 之外的 URI 尝试打开。
        if (target != null && (target.startsWith("http://") || target.startsWith("https://"))) {
            return new ResolvedFile(Uri.parse(target), null, displayName, mime);
        }

        throw new FileNotFoundException("未找到文件：" + displayName);
    }

    private boolean isBuiltinAssetTarget(String target) {
        if (target == null) return false;
        return target.startsWith("exports/")
                || target.startsWith("public/exports/")
                || target.startsWith("android_asset/")
                || target.contains("/exports/");
    }

    private File copyAssetToCache(String target, String name) throws Exception {
        String path = target;
        if (path.startsWith("file://")) path = Uri.parse(path).getPath();
        if (path.startsWith("android_asset/")) path = path.substring("android_asset/".length());
        if (path.startsWith("/")) path = path.substring(1);

        String[] candidates = new String[]{
                path,
                "public/" + path,
                "assets/public/" + path
        };
        InputStream input = null;
        for (String candidate : candidates) {
            try {
                input = activity.getAssets().open(candidate);
                break;
            } catch (Exception ignore) {
                input = null;
            }
        }
        if (input == null) throw new FileNotFoundException("内置资源不存在：" + target);

        String safeName = ensureExtension(sanitizeName(name), guessMime(name));
        File cacheDir = new File(activity.getCacheDir(), "gc_open");
        if (!cacheDir.exists()) cacheDir.mkdirs();
        File out = uniqueFile(cacheDir, safeName);
        FileOutputStream fos = new FileOutputStream(out);
        try {
            copy(input, fos);
            fos.flush();
        } finally {
            fos.close();
            input.close();
        }
        return out;
    }

    private Uri findDownloadMediaUri(String displayName) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || displayName == null) return null;
        Cursor cursor = null;
        try {
            cursor = activity.getContentResolver().query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[]{MediaStore.Downloads._ID},
                    MediaStore.Downloads.DISPLAY_NAME + "=? AND "
                            + MediaStore.Downloads.RELATIVE_PATH + " LIKE ?",
                    new String[]{displayName, "Download/" + DOWNLOAD_DIR + "/%"},
                    null);
            if (cursor != null && cursor.moveToFirst()) {
                long id = cursor.getLong(0);
                return Uri.withAppendedPath(MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                        String.valueOf(id));
            }
        } catch (Exception e) {
            Log.w(TAG, "findDownloadMediaUri failed", e);
        } finally {
            if (cursor != null) cursor.close();
        }
        return null;
    }

    private JSONArray queryMediaStoreDownloads() throws Exception {
        JSONArray array = new JSONArray();
        String selection = MediaStore.Downloads.RELATIVE_PATH + " LIKE ?";
        String[] args = new String[]{"Download/" + DOWNLOAD_DIR + "/%"};
        Cursor cursor = null;
        try {
            cursor = activity.getContentResolver().query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[]{
                            MediaStore.Downloads._ID,
                            MediaStore.Downloads.DISPLAY_NAME,
                            MediaStore.Downloads.SIZE,
                            MediaStore.Downloads.DATE_MODIFIED,
                            MediaStore.Downloads.MIME_TYPE,
                            MediaStore.Downloads.RELATIVE_PATH,
                            MediaStore.MediaColumns.DATA
                    },
                    selection, args,
                    MediaStore.Downloads.DATE_MODIFIED + " DESC");
            if (cursor == null) return array;
            while (cursor.moveToNext()) {
                long id = cursor.getLong(cursor.getColumnIndexOrThrow(MediaStore.Downloads._ID));
                Uri uri = Uri.withAppendedPath(MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                        String.valueOf(id));
                JSONObject item = new JSONObject();
                item.put("uri", uri.toString());
                putCursorString(item, cursor, MediaStore.Downloads.DISPLAY_NAME, "name");
                putCursorLong(item, cursor, MediaStore.Downloads.SIZE, "size");
                putCursorString(item, cursor, MediaStore.Downloads.MIME_TYPE, "mime");
                putCursorString(item, cursor, MediaStore.MediaColumns.DATA, "path");
                long modified = cursor.getLong(
                        cursor.getColumnIndexOrThrow(MediaStore.Downloads.DATE_MODIFIED));
                item.put("date", formatDate(modified * 1000L));
                item.put("relativePath", cursor.getString(
                        cursor.getColumnIndexOrThrow(MediaStore.Downloads.RELATIVE_PATH)));
                array.put(item);
            }
        } finally {
            if (cursor != null) cursor.close();
        }
        return array;
    }

    private JSONArray queryLegacyDownloads() throws Exception {
        JSONArray array = new JSONArray();
        File dir = new File(Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_DOWNLOADS), DOWNLOAD_DIR);
        if (!dir.exists() || !dir.isDirectory()) return array;
        File[] files = dir.listFiles();
        if (files == null) return array;
        for (File file : files) {
            if (!file.isFile()) continue;
            JSONObject item = new JSONObject();
            Uri uri = FileProvider.getUriForFile(activity, authority(), file);
            item.put("uri", uri.toString());
            item.put("path", file.getAbsolutePath());
            item.put("name", file.getName());
            item.put("size", file.length());
            item.put("mime", guessMime(file.getName()));
            item.put("date", formatDate(file.lastModified()));
            array.put(item);
        }
        return array;
    }

    private JSONArray queryAppDownloads() throws Exception {
        JSONArray array = new JSONArray();
        File dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null || !dir.exists() || !dir.isDirectory()) return array;
        File[] files = dir.listFiles();
        if (files == null) return array;
        for (File file : files) {
            if (!file.isFile()) continue;
            JSONObject item = new JSONObject();
            Uri uri = FileProvider.getUriForFile(activity, authority(), file);
            item.put("uri", uri.toString());
            item.put("path", file.getAbsolutePath());
            item.put("name", file.getName());
            item.put("size", file.length());
            item.put("mime", guessMime(file.getName()));
            item.put("date", formatDate(file.lastModified()));
            array.put(item);
        }
        return array;
    }

    private void handleDeleteSecurityException(SecurityException exception, final String callbackId) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                && exception instanceof RecoverableSecurityException) {
            final RecoverableSecurityException recoverable = (RecoverableSecurityException) exception;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        int requestCode = deleteRequestSeq++;
                        deleteCallbacks.put(requestCode, callbackId);
                        IntentSender sender = recoverable.getUserAction().getActionIntent().getIntentSender();
                        activity.startIntentSenderForResult(sender, requestCode, null, 0, 0, 0);
                    } catch (Exception e) {
                        fail(callbackId, e, "无法发起系统删除确认");
                    }
                }
            });
        } else {
            fail(callbackId, exception, "删除被系统拒绝，请检查文件权限");
        }
    }

    /* ---------------- 工具 ---------------- */

    private boolean hasWritePermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return true;
        return ContextCompat.checkSelfPermission(activity,
                android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void ensureWritePermission(String callbackId) throws Exception {
        if (hasWritePermission()) return;
        throw new SecurityException("NEED_STORAGE_PERMISSION");
    }

    private String sanitizeName(String name) {
        if (name == null) return "指导性案例导出";
        String cleaned = name.replaceAll("[\\\\/:*?\"<>|\\u0000-\\u001f]", "_")
                .replaceAll("\\s+", " ").trim();
        while (cleaned.startsWith(".")) cleaned = cleaned.substring(1);
        if (cleaned.length() == 0) cleaned = "指导性案例导出";
        if (cleaned.length() > 180) cleaned = cleaned.substring(0, 180);
        return cleaned;
    }

    private String ensureExtension(String name, String mime) {
        if (name == null) name = "export";
        if (name.toLowerCase(Locale.ROOT).matches(".*\\.[a-z0-9]{1,8}$")) return name;
        String ext = "bin";
        if (mime != null) {
            if (mime.contains("pdf")) ext = "pdf";
            else if (mime.contains("markdown")) ext = "md";
            else if (mime.contains("csv")) ext = "csv";
            else if (mime.contains("json")) ext = "json";
            else if (mime.contains("html")) ext = "html";
            else if (mime.contains("text")) ext = "txt";
        } else {
            String guessed = URLConnection.guessContentTypeFromName(name);
            if (guessed != null) return ensureExtension(name, guessed);
        }
        return name + "." + ext;
    }

    private String guessMime(String name) {
        if (name == null) return "application/octet-stream";
        String lower = name.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".pdf")) return "application/pdf";
        if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown; charset=utf-8";
        if (lower.endsWith(".csv")) return "text/csv; charset=utf-8";
        if (lower.endsWith(".json")) return "application/json; charset=utf-8";
        if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
        String mime = URLConnection.guessContentTypeFromName(name);
        return mime == null ? "application/octet-stream" : mime;
    }

    private String formatDate(long time) {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.CHINA).format(new Date(time));
    }

    private void appendJson(JSONArray target, JSONArray source) throws Exception {
        if (source == null) return;
        for (int i = 0; i < source.length(); i++) {
            target.put(source.get(i));
        }
    }

    private void copy(InputStream input, OutputStream output) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        int read;
        while ((read = input.read(buffer)) != -1) {
            output.write(buffer, 0, read);
        }
    }

    private void success(String callbackId, JSONObject data) {
        if (callbackId == null) return;
        try {
            if (data == null) data = new JSONObject();
            data.put("ok", true);
            postCallback(callbackId, data);
        } catch (Exception e) {
            Log.e(TAG, "success callback failed", e);
        }
    }

    private void fail(String callbackId, Exception e, String fallback) {
        String message = fallback;
        String code = "UNKNOWN";
        if (e != null) {
            if (e.getMessage() != null && e.getMessage().length() > 0) message = e.getMessage();
            if (e instanceof SecurityException) code = "PERMISSION_DENIED";
            if ("NEED_STORAGE_PERMISSION".equals(e.getMessage())) code = "NEED_STORAGE_PERMISSION";
        }
        fail(callbackId, code, message);
    }

    private void fail(String callbackId, String code, String message) {
        if (callbackId == null) return;
        try {
            JSONObject data = new JSONObject();
            data.put("ok", false);
            data.put("code", code == null ? "UNKNOWN" : code);
            data.put("msg", message == null ? "操作失败" : message);
            postCallback(callbackId, data);
        } catch (Exception ignore) {}
    }

    private void postCallback(final String callbackId, final JSONObject data) {
        final String json = data.toString();
        webView.post(new Runnable() {
            @Override
            public void run() {
                String js = "(function(){try{if(window.__gcFileCallback){window.__gcFileCallback("
                        + JSONObject.quote(callbackId) + "," + json + ");}}catch(e){console.error(e);}})();";
                webView.evaluateJavascript(js, null);
            }
        });
    }

    private static class ResolvedFile {
        final Uri uri;
        final File file;
        final String displayName;
        final String mime;

        ResolvedFile(Uri uri, File file, String displayName, String mime) {
            this.uri = uri;
            this.file = file;
            this.displayName = displayName;
            this.mime = mime;
        }
    }

    /** 供 MainActivity 在 onRenderProcessGone 中调用；返回 true 表示已处理。 */
    public static boolean handleRenderProcessGone(@NonNull final Activity activity,
                                                  @NonNull WebView view,
                                                  @NonNull android.webkit.RenderProcessGoneDetail detail) {
        Log.e(TAG, "WebView renderer gone; didCrash=" + detail.didCrash());
        Toast.makeText(activity, "页面内存不足，正在恢复…", Toast.LENGTH_SHORT).show();
        activity.recreate();
        return true;
    }
}

# 安卓文件桥与大文件下载修复说明

本次前端改动已经覆盖：

- CSV、收藏 Markdown、批注 Markdown、JSON 备份、PDF、离线 MD/PDF 的下载、打开、改名、删除。
- “我的”页新增收藏 **CSV / MD / 清空**。
- 下载页新增“本机下载目录”，可直接打开或删除本应用保存的文件。
- 下载记录区分“仅删除记录”和“同时删除原文件”；系统要求确认时走 Android 删除确认。
- 大 PDF、离线全量包优先交给安卓原生下载器，不再先把几十 MB 文件读入网页内存。
- 已存在于下载目录的离线文件，再次点击下载时优先直接打开；“重新下载”才强制重新拉取。
- 前端增加全局异常和未处理 Promise 记录；安卓侧可在 WebView 渲染进程退出时恢复页面。

> 前端文件语法已通过 `node --check app.js`。安卓 Java、Gradle、APK 签名和真机删除/打开行为尚未在当前云端编译验证；必须用原工程和原签名密钥构建后真机验收。

## 1. 安卓工程接入

### 1.1 复制 Java 文件

将：

```text
android-native/app/src/main/java/com/example/guidecases/GCNativeFileBridge.java
```

复制到现有安卓工程的对应源码目录。

如果现有工程的包名不是 `com.example.guidecases`，需要同时修改：

1. Java 文件第一行 `package ...;`；
2. 文件移动到与包名一致的目录；
3. `MainActivity.capacitor.example.java` 的 `package` 和 import。

### 1.2 复制 FileProvider 路径

将：

```text
android-native/app/src/main/res/xml/gc_file_paths.xml
```

复制到：

```text
app/src/main/res/xml/gc_file_paths.xml
```

### 1.3 合并 AndroidManifest

参考 `AndroidManifest.snippet.xml`：

- Android 10 及以上通过 MediaStore 写入公共 Download，通常不需要 `WRITE_EXTERNAL_STORAGE`。
- Android 9 及以下保留 `WRITE_EXTERNAL_STORAGE`，并在运行时申请。
- 在 `<application>` 内加入 `FileProvider`。

如果 manifest 已经有同名 `FileProvider`，不要重复声明；把 `gc_file_paths.xml` 中的路径合并进现有 `file_paths.xml`，并确认 authority 为：

```text
${applicationId}.fileprovider
```

Java 中使用的是 `activity.getPackageName() + ".fileprovider"`，因此与 `applicationId` 保持一致。

### 1.4 Gradle 依赖

若工程没有 AndroidX，在 app 的 `build.gradle` 中加入：

```gradle
dependencies {
    implementation 'androidx.core:core:1.13.1'
}
```

Capacitor 工程通常已经包含 AndroidX，无需重复添加版本。

### 1.5 注册桥和下载监听

Capacitor 工程可参考：

```text
android-native/MainActivity.capacitor.example.java
```

核心代码：

```java
WebView webView = getBridge().getWebView();
GCNativeFileBridge bridge = new GCNativeFileBridge(this, webView);
bridge.attach(); // 注册为 window.GCFile

webView.setDownloadListener((url, userAgent, disposition, mime, length) -> {
    String name = URLUtil.guessFileName(url, disposition, mime);
    bridge.downloadUrl(url, name, mime);
});
```

同时转发：

```java
@Override
public void onActivityResult(int requestCode, int resultCode, Intent data) {
    super.onActivityResult(requestCode, resultCode, data);
    if (gcFileBridge != null) {
        gcFileBridge.onActivityResult(requestCode, resultCode, data);
    }
}

@Override
public void onRequestPermissionsResult(
        int requestCode, String[] permissions, int[] grantResults) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    if (gcFileBridge != null) {
        gcFileBridge.onRequestPermissionsResult(
                requestCode, permissions, grantResults);
    }
}
```

如果是普通 WebView 工程，在现有 WebView 初始化后执行同样的 `attach()` 和 `setDownloadListener()`。

### 1.6 渲染进程崩溃恢复

在现有 `WebViewClient.onRenderProcessGone` 中调用：

```java
@Override
public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
    return GCNativeFileBridge.handleRenderProcessGone(MainActivity.this, view, detail);
}
```

当前恢复策略是提示并 `activity.recreate()`，避免渲染进程崩溃后整个 App 直接退出。若原工程已有 Capacitor 自己的 `WebViewClient`，不要直接替换整个 Client；应在其原有 `onRenderProcessGone` 中加入上述转发。

## 2. 前端回调协议

安卓注册名是 `GCFile`。旧版 `GCNative.deleteDownloadFile` 仍保留兼容。

所有异步方法最后一个参数为回调 ID，安卓完成后调用：

```js
window.__gcFileCallback(callbackId, {
  ok: true,
  uri: 'content://...',
  path: '/storage/emulated/0/Download/...',
  name: 'xxx.pdf',
  size: 123456,
  mime: 'application/pdf'
});
```

失败时：

```js
{
  ok: false,
  code: 'PERMISSION_DENIED' | 'NEED_STORAGE_PERMISSION'
      | 'DELETE_CANCELLED' | 'NOT_FOUND' | 'NO_VIEWER',
  msg: '具体原因'
}
```

前端统一封装在 `app.js` 的 `GCFile` 对象中。网页端没有原生桥时，仍使用 Blob、下载属性和系统分享作为降级路径。

## 3. 收藏记录的边界

收藏、批注、阅读进度和导出记录保存在浏览器/ WebView 本地存储中：

- 清空收藏只删除应用内收藏数据，不会删除已经导出的 CSV/MD/JSON 文件。
- 导出的 CSV/MD/JSON 是独立文件；删除它们需要在“下载”页选择“同时删除原文件”。
- JSON 备份可通过“我的 → 备份与恢复”恢复；恢复前建议先导出当前数据。

## 4. 全量包和缓存

需要区分三类“缓存”：

1. **案例数据缓存**：IndexedDB/localStorage 中的 551 篇正文和版本哈希，例如 `b67e055408`。
2. **HTTP 缓存**：`data.js`、字体、PDF 组件等静态资源的浏览器缓存。
3. **已下载文件缓存**：Download 目录中的 PDF/MD/CSV 等实体文件。

版本哈希一致只能说明案例数据没有变化，不代表 Download 目录中一定存在全量 PDF/MD。本次修复会在原生下载成功后持久化 `uri`、`path`、`size`、`mime`；再次打开或下载时优先复用该文件。若用户手动删除、移动或系统清理了文件，前端会重新下载。

## 5. 真机验收清单

建议至少覆盖：

1. 收藏 3 个案例，分别导出 CSV、MD；确认文件名、行数、字段和中文不乱码。
2. 导出批注 MD、JSON 备份。
3. 下载全量 PDF、全量 MD；确认不出现页面卡死、白屏或返回下载页后退出。
4. 在下载页打开 CSV/MD/PDF；确认分别调起表格、文本、PDF 阅读器。
5. 删除一条导出记录但保留原文件；再删除一次并选择同时删除原文件。
6. 从“本机下载目录”打开、删除文件。
7. 删除其他应用创建的 Download 文件时，确认系统删除确认流程正常。
8. 断网后打开已缓存案例和已下载文件；确认不会误触发重新下载。
9. 下载过程中按 Home、返回、切换页面，再回到下载页；确认不闪退、不重复创建大量文件。
10. 安卓 9 及以下首次写入时验证存储权限申请；安卓 10+ 验证无需传统存储权限。
11. 用 `adb logcat -s GCFileBridge` 查看文件桥异常；用 `adb shell dumpsys package <包名> | grep -A20 FileProvider` 检查 Provider。

## 6. 签名与覆盖升级

当前云端仍未找到旧 APK 的原始 `lawbook.jks`、别名和密码。若新包使用不同签名，无法覆盖安装旧版，必须先做：

1. JSON 备份或导出收藏/批注；
2. 卸载旧版；
3. 安装新签名 APK；
4. 恢复 JSON。

只有找到原 keystore、别名、密码并确认证书 SHA-256 与旧包一致后，才能发布可覆盖升级的 APK。旧包历史指纹为：

```text
SHA-256: 259c0d129a6ee5bfeadef2972d8e14be87baa732c5ef9955491930a8d136e0b6
```

## 7. 尚未完成的真机验证

当前没有 Android SDK、原安卓工程、签名密钥和连接设备，因此不能声称：

- APK 已编译成功；
- 所有厂商 ROM 的公共 Download 删除行为一致；
- 真机 PDF 阅读器、WPS、表格应用的调起结果均已验证；
- 新 APK 可覆盖旧版。

前端静态语法检查已经通过；安卓代码需要在原工程中编译，并按上面的清单验收。

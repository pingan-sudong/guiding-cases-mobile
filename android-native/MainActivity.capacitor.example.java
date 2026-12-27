package com.example.guidecases;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.URLUtil;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

/**
 * 若现有工程是 Capacitor 壳，可把 MainActivity 改成下面的结构。
 * 如果原 MainActivity 已有其他逻辑，请保留原代码，只加入：
 *   1. gcFileBridge 字段；
 *   2. onCreate 中 attach 与 setDownloadListener；
 *   3. onActivityResult / onRequestPermissionsResult 转发。
 */
public class MainActivity extends BridgeActivity {
    private GCNativeFileBridge gcFileBridge;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;

        gcFileBridge = new GCNativeFileBridge(this, webView);
        gcFileBridge.attach();

        // 网页中未被 JS 拦截的下载链接，交给系统下载器/文件桥处理。
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (gcFileBridge == null) return;
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            gcFileBridge.downloadUrl(url, name, mimeType);
        });
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (gcFileBridge != null) {
            gcFileBridge.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (gcFileBridge != null) {
            gcFileBridge.onRequestPermissionsResult(requestCode, permissions, grantResults);
        }
    }
}

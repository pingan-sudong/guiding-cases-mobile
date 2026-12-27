// 普通 WebView 工程：在现有 WebViewClient 中加入以下方法。
// 若使用 Capacitor，不要直接 new 一个会替换 Capacitor 桥接逻辑的 WebViewClient；
// 应在 Capacitor 现有 WebViewClient 的 onRenderProcessGone 中转发到本工具类。
@Override
public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
    return GCNativeFileBridge.handleRenderProcessGone(MainActivity.this, view, detail);
}

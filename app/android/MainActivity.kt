package io.github.miaowfisherspeaker.meownotebook

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val content = findViewById<android.view.View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.settings.allowFileAccess = false
        webView.setDownloadListener { url, _, _, _, _ ->
            val uri = Uri.parse(url)
            if (uri.scheme == "http" || uri.scheme == "https") {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            }
        }
        // 只回退当前网站内的页面,不要从历史记录重新打开已经断开的服务器。
        onBackPressedDispatcher.addCallback(this) {
            val current = Uri.parse(webView.url ?: "")
            val history = webView.copyBackForwardList()
            val previous = if (history.currentIndex > 0) history.getItemAtIndex(history.currentIndex - 1) else null
            val prev = previous?.url?.let { Uri.parse(it) }
            when {
                current.host == "tauri.localhost" -> moveTaskToBack(true)
                prev != null && prev.scheme == current.scheme && prev.authority == current.authority -> webView.goBack()
                else -> webView.loadUrl("https://tauri.localhost/index.html?manual=1")
            }
        }
    }
}

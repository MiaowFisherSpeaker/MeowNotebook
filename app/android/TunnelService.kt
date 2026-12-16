package io.github.miaowfisherspeaker.meownotebook

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat

// SSH 隧道由同进程的 Rust 管理。只在有活动隧道时运行,不在进程被回收后自行启动。
class TunnelService : Service() {
    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val channel = "ssh"
        if (Build.VERSION.SDK_INT >= 26) {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(channel, "SSH 连接", NotificationManager.IMPORTANCE_LOW))
        }
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, channel)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle("MeowNotebook · SSH 已连接")
            .setContentText("正在转发端口，点此返回应用管理连接")
            .setOngoing(true)
            .setContentIntent(open)
            .build()
        startForeground(1, notification)
        return START_NOT_STICKY
    }
}

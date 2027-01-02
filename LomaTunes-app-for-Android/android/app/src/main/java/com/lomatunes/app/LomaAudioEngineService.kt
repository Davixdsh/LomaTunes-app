package com.lomatunes.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Foreground service keeping LomaAudioEngine playback alive, with
 * media notification controls (previous / play-pause / next,
 * Davi 2026-12-26). Actions are delivered to the JS Player
 * session through LomaAudioEngineModule's receiver, so the
 * notification drives the same queue as the in-app miniplayer.
 */
class LomaAudioEngineService : Service() {

    companion object {
        const val EXTRA_TITLE = "title"
        const val EXTRA_ARTIST = "artist"
        const val EXTRA_PLAYING = "playing"
        const val ACTION_MEDIA = "com.lomatunes.app.MEDIA_ACTION"
        const val EXTRA_ACTION = "action"
        private const val CHANNEL_ID = "loma_audio_engine"
        private const val NOTIFICATION_ID = 4711
    }

    private var title = "LomaTunes"
    private var artist = ""
    private var playing = true

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_MEDIA) {
            val action = intent.getStringExtra(EXTRA_ACTION) ?: return START_STICKY
            if (action == "toggle") playing = !playing
            sendBroadcast(Intent(ACTION_MEDIA).setPackage(packageName)
                .putExtra(EXTRA_ACTION, action))
            val notification = buildNotification()
            val manager = getSystemService(NotificationManager::class.java)
            manager.notify(NOTIFICATION_ID, notification)
            return START_STICKY
        }
        title = intent?.getStringExtra(EXTRA_TITLE)?.ifEmpty { "LomaTunes" } ?: title
        artist = intent?.getStringExtra(EXTRA_ARTIST) ?: artist
        if (intent?.hasExtra(EXTRA_PLAYING) == true) {
            playing = intent.getBooleanExtra(EXTRA_PLAYING, true)
        }
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        return START_STICKY
    }

    private fun actionIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, LomaAudioEngineService::class.java)
            .setAction(ACTION_MEDIA).putExtra(EXTRA_ACTION, action)
        return PendingIntent.getService(this, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun buildNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(NotificationChannel(
                CHANNEL_ID, "Reprodução de música",
                NotificationManager.IMPORTANCE_LOW))
        }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION") Notification.Builder(this)
        }
        val openIntent = packageManager.getLaunchIntentForPackage(packageName)
        val contentIntent = openIntent?.let {
            PendingIntent.getActivity(this, 0, it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
        return builder
            .setContentTitle(title)
            .setContentText(artist)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .setContentIntent(contentIntent)
            .addAction(Notification.Action.Builder(
                android.R.drawable.ic_media_previous, "Anterior",
                actionIntent("previous", 1)).build())
            .addAction(Notification.Action.Builder(
                if (playing) android.R.drawable.ic_media_pause
                else android.R.drawable.ic_media_play,
                if (playing) "Pausar" else "Tocar",
                actionIntent("toggle", 2)).build())
            .addAction(Notification.Action.Builder(
                android.R.drawable.ic_media_next, "Próxima",
                actionIntent("next", 3)).build())
            .setStyle(Notification.MediaStyle()
                .setShowActionsInCompactView(0, 1, 2))
            .build()
    }
}

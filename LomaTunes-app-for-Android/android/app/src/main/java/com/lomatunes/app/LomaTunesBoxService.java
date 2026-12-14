package com.lomatunes.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;

import com.facebook.react.HeadlessJsTaskService;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.jstasks.HeadlessJsTaskConfig;

import java.util.UUID;

public final class LomaTunesBoxService extends HeadlessJsTaskService {
    private static final String CHANNEL = "lomatunes_box";
    private static final String STOP = "com.lomatunes.app.STOP_BOX";
    private static final int NOTIFICATION = 3218;
    private static final Object LOCK = new Object();
    private static String runningId;
    private static Promise onStop;
    private String runId;

    static void waitForStop(String id, Promise promise) {
        synchronized (LOCK) {
            if (!id.equals(runningId) || onStop != null) promise.resolve(null);
            else onStop = promise;
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (runId != null) return START_NOT_STICKY;

        startForeground(NOTIFICATION, buildNotification());
        runId = UUID.randomUUID().toString();
        synchronized (LOCK) { runningId = runId; }
        WritableMap data = Arguments.createMap();
        data.putString("runId", runId);
        startTask(new HeadlessJsTaskConfig("LomaTunesBoxBackground", data, 0, true));
        return START_NOT_STICKY;
    }

    private Notification buildNotification() {
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            manager.createNotificationChannel(new NotificationChannel(
                    CHANNEL, "LomaTunesBox", NotificationManager.IMPORTANCE_LOW));
            builder = new Notification.Builder(this, CHANNEL);
        } else {
            builder = new Notification.Builder(this);
        }

        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, LomaTunesBoxService.class).setAction(STOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return builder.setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle("LomaTunesBox")
                .setContentText("Atendendo a caixa em segundo plano")
                .setContentIntent(open)
                .setOngoing(true)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Desativar", stop)
                .build();
    }

    @Override public void onDestroy() {
        synchronized (LOCK) {
            if (runId != null && runId.equals(runningId)) {
                runningId = null;
                if (onStop != null) onStop.resolve(null);
                onStop = null;
            }
        }
        if (runId != null) super.onDestroy();
    }
}

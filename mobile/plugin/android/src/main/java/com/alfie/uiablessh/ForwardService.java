package com.alfie.uiablessh;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * C10: keeps port forwards (and their SSH sessions) alive while Uiable Connect is in the background.
 * Runs only while at least one forward is active; the ongoing notification shows how many.
 * Android 14+ needs a foreground service type: dataSync (declared in the plugin's AndroidManifest).
 */
public class ForwardService extends Service {
    static final String CH = "uc_forwards"; static final int NID = 4711; static final String EXTRA = "count";
    private PowerManager.WakeLock lock;

    static void start(Context ctx, int count) {
        Intent i = new Intent(ctx, ForwardService.class).putExtra(EXTRA, count);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
    }
    static void stop(Context ctx) { ctx.stopService(new Intent(ctx, ForwardService.class)); }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        int n = intent == null ? 1 : intent.getIntExtra(EXTRA, 1);
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null && nm.getNotificationChannel(CH) == null)
            nm.createNotificationChannel(new NotificationChannel(CH, "Port forwards", NotificationManager.IMPORTANCE_LOW));
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = open == null ? null : PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH) : new Notification.Builder(this);
        b.setContentTitle("Uiable Connect").setContentText(n == 1 ? "1 port forward active" : n + " port forwards active")
            .setSmallIcon(getApplicationInfo().icon).setOngoing(true);
        if (pi != null) b.setContentIntent(pi);
        Notification note = b.build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(NID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC); else startForeground(NID, note);
        if (lock == null) { PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) { lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "uiable:forwards"); lock.setReferenceCounted(false); lock.acquire(6 * 60 * 60 * 1000L); } }
        return START_NOT_STICKY; // if Android kills the app the SSH sessions are gone anyway: don't restart an empty service
    }
    @Override public void onDestroy() { if (lock != null && lock.isHeld()) lock.release(); lock = null; super.onDestroy(); }
    @Override public IBinder onBind(Intent intent) { return null; }
}

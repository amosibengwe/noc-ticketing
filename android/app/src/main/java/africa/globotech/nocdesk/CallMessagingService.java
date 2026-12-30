package africa.globotech.nocdesk;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.capacitorjs.plugins.pushnotifications.MessagingService;

import java.util.Map;

/**
 * FCM service for voice-call data messages. Extends the Capacitor push
 * service so ordinary notifications keep working exactly as before;
 * incoming-call messages additionally raise the full-screen call UI when
 * the app is not in the foreground.
 */
public class CallMessagingService extends MessagingService {

    public static final String CALL_CHANNEL_ID = "noc-desk-calls";

    @Override
    public void onMessageReceived(com.google.firebase.messaging.RemoteMessage remoteMessage) {
        Map<String, String> data = remoteMessage.getData();
        String type = data.get("type");
        // Always forward to the Capacitor plugin so the WebView state and
        // ordinary push handling are preserved.
        super.onMessageReceived(remoteMessage);
        if ("incoming_call".equals(type)) {
            handleIncomingCall(data);
        } else if ("call_update".equals(type)) {
            handleCallUpdate(data);
        }
    }

    private void handleIncomingCall(Map<String, String> data) {
        // App already in the foreground: the WebView call UI (fed over SSE
        // and the Capacitor push event) handles ringing; don't double-ring.
        if (MainActivity.isForeground) return;

        String callId = value(data, "callId");
        String callerName = value(data, "callerName");
        String ticketNumber = value(data, "ticketNumber");

        ensureCallChannel();

        Intent fullScreenIntent = new Intent(this, IncomingCallActivity.class);
        fullScreenIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_CALL_ID, callId);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_CALLER_NAME, callerName);
        fullScreenIntent.putExtra(IncomingCallActivity.EXTRA_TICKET_NUMBER, ticketNumber);
        int requestCode = callId.hashCode();
        PendingIntent fullScreenPending = PendingIntent.getActivity(
                this, requestCode, fullScreenIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification notification = new NotificationCompat.Builder(this, CALL_CHANNEL_ID)
                .setSmallIcon(getResources().getIdentifier("ic_stat_noc_desk", "drawable", getPackageName()))
                .setContentTitle(callerName == null || callerName.isEmpty() ? "Incoming call" : callerName)
                .setContentText(ticketNumber == null || ticketNumber.isEmpty() ? "Incoming voice call" : "Incoming call · Re: " + ticketNumber)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setFullScreenIntent(fullScreenPending, true)
                .setContentIntent(fullScreenPending)
                .build();

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(requestCode, notification);
        }

        // Direct launch (works when the system permits background activity
        // starts, e.g. a freshly received high-priority FCM wake-up). If the
        // platform blocks it, the full-screen notification above still shows.
        try {
            startActivity(fullScreenIntent);
        } catch (Exception ignored) {
            // fall back to the full-screen notification
        }
    }

    private void handleCallUpdate(Map<String, String> data) {
        String callId = value(data, "callId");
        if (callId == null || callId.isEmpty()) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(callId.hashCode());
        Intent broadcast = new Intent(IncomingCallActivity.ACTION_CALL_UPDATE);
        broadcast.setPackage(getPackageName());
        broadcast.putExtra(IncomingCallActivity.EXTRA_CALL_ID, callId);
        broadcast.putExtra("nocCallEvent", value(data, "event"));
        sendBroadcast(broadcast);
    }

    private void ensureCallChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CALL_CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CALL_CHANNEL_ID, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Incoming NOC Desk voice calls");
        channel.setBypassDnd(true);
        channel.enableVibration(true);
        nm.createNotificationChannel(channel);
        // Audio focus is managed by the WebView once the call is accepted.
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            // permission already granted; nothing extra to do
        }
    }

    private static String value(Map<String, String> data, String key) {
        String v = data.get(key);
        return v == null ? "" : v;
    }
}

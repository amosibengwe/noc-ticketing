package africa.globotech.nocdesk;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Full-screen incoming voice-call screen shown when a call arrives while
 * the app is closed, backgrounded or the device is locked. Accept/Decline
 * hand the decision to the WebView app (which owns the session/signalling).
 */
public class IncomingCallActivity extends Activity {

    public static final String EXTRA_CALL_ID = "nocCallId";
    public static final String EXTRA_CALLER_NAME = "nocCallerName";
    public static final String EXTRA_TICKET_NUMBER = "nocTicketNumber";
    public static final String ACTION_CALL_UPDATE = "africa.globotech.nocdesk.CALL_UPDATE";

    private Vibrator vibrator;
    private PowerManager.WakeLock wakeLock;
    private String callId;

    private final BroadcastReceiver updateReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String updatedCallId = intent.getStringExtra(EXTRA_CALL_ID);
            if (callId != null && callId.equals(updatedCallId)) {
                finish();
            }
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }

        Intent intent = getIntent();
        callId = intent != null ? intent.getStringExtra(EXTRA_CALL_ID) : null;
        String callerName = intent != null ? intent.getStringExtra(EXTRA_CALLER_NAME) : null;
        String ticketNumber = intent != null ? intent.getStringExtra(EXTRA_TICKET_NUMBER) : null;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setBackgroundColor(Color.parseColor("#0B1526"));
        int pad = (int) (28 * getResources().getDisplayMetrics().density);
        root.setPadding(pad, pad, pad, pad);

        TextView label = new TextView(this);
        label.setText("Incoming voice call");
        label.setTextColor(Color.parseColor("#8FB4E8"));
        label.setTextSize(14);
        label.setGravity(Gravity.CENTER);
        root.addView(label);

        TextView name = new TextView(this);
        name.setText(callerName == null || callerName.isEmpty() ? "NOC Desk user" : callerName);
        name.setTextColor(Color.WHITE);
        name.setTextSize(28);
        name.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams nameParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        nameParams.topMargin = pad / 2;
        name.setLayoutParams(nameParams);
        root.addView(name);

        TextView sub = new TextView(this);
        sub.setText(ticketNumber == null || ticketNumber.isEmpty() ? "NOC Desk" : "Re: " + ticketNumber);
        sub.setTextColor(Color.parseColor("#C7D5EA"));
        sub.setTextSize(15);
        sub.setGravity(Gravity.CENTER);
        root.addView(sub);

        LinearLayout buttons = new LinearLayout(this);
        buttons.setOrientation(LinearLayout.HORIZONTAL);
        buttons.setGravity(Gravity.CENTER);
        buttons.setPadding(0, pad, 0, 0);

        Button decline = new Button(this);
        decline.setText("Decline");
        decline.setTextColor(Color.WHITE);
        decline.setBackgroundColor(Color.parseColor("#C0392B"));
        decline.setOnClickListener(v -> forward("decline"));
        LinearLayout.LayoutParams declineParams = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        declineParams.setMargins(0, 0, pad / 2, 0);
        decline.setLayoutParams(declineParams);
        buttons.addView(decline);

        Button accept = new Button(this);
        accept.setText("Accept");
        accept.setTextColor(Color.WHITE);
        accept.setBackgroundColor(Color.parseColor("#1E9E57"));
        accept.setOnClickListener(v -> forward("accept"));
        LinearLayout.LayoutParams acceptParams = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        acceptParams.setMargins(pad / 2, 0, 0, 0);
        accept.setLayoutParams(acceptParams);
        buttons.addView(accept);

        root.addView(buttons);
        setContentView(root);

        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nocdesk:incoming-call");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(60 * 1000L);
        }

        vibrator = (Vibrator) getSystemService(VIBRATOR_SERVICE);
        if (vibrator != null && vibrator.hasVibrator()) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createWaveform(new long[]{0, 500, 300, 500, 1200}, 0));
            } else {
                vibrator.vibrate(new long[]{0, 500, 300, 500, 1200}, 0);
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(updateReceiver, new IntentFilter(ACTION_CALL_UPDATE), Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(updateReceiver, new IntentFilter(ACTION_CALL_UPDATE));
        }
    }

    private void forward(String action) {
        stopRingingFeedback();
        if (callId != null) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(callId.hashCode());
            Intent launch = new Intent(this, MainActivity.class);
            launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            launch.putExtra("nocCallAction", action);
            launch.putExtra(EXTRA_CALL_ID, callId);
            startActivity(launch);
        }
        finish();
    }

    private void stopRingingFeedback() {
        if (vibrator != null) vibrator.cancel();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
    }

    @Override
    protected void onDestroy() {
        stopRingingFeedback();
        try {
            unregisterReceiver(updateReceiver);
        } catch (IllegalArgumentException ignored) {
            // receiver was never registered
        }
        super.onDestroy();
    }
}

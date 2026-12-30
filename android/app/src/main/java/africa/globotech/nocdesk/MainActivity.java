package africa.globotech.nocdesk;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.CookieManager;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** True while the WebView UI is in the foreground (used by the call FCM service). */
    public static volatile boolean isForeground = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(NocAppUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        CookieManager.getInstance().setAcceptThirdPartyCookies(getBridge().getWebView(), true);
        deliverPendingCallAction(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        isForeground = true;
        deliverPendingCallAction(getIntent());
    }

    @Override
    public void onPause() {
        isForeground = false;
        super.onPause();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        deliverPendingCallAction(intent);
    }

    /** Hands Accept/Decline from the native incoming-call screen to the WebView app. */
    private void deliverPendingCallAction(Intent intent) {
        if (intent == null || getBridge() == null || getBridge().getWebView() == null) return;
        String action = intent.getStringExtra("nocCallAction");
        String callId = intent.getStringExtra(IncomingCallActivity.EXTRA_CALL_ID);
        if (action == null || callId == null) return;
        intent.removeExtra("nocCallAction");
        intent.removeExtra(IncomingCallActivity.EXTRA_CALL_ID);
        String safeAction = action.replaceAll("[^a-zA-Z]", "");
        String safeCallId = callId.replaceAll("[^A-Za-z0-9_-]", "");
        String json = "{action:'" + safeAction + "',callId:'" + safeCallId + "'}";
        try {
            getBridge().getWebView().evaluateJavascript(
                    "window.__nocPendingCallAction=" + json + ";"
                            + "if(window.__nocHandleNativeCallAction)window.__nocHandleNativeCallAction(window.__nocPendingCallAction);",
                    null);
        } catch (Exception ignored) {
            // WebView not ready yet; the app checks __nocPendingCallAction on load.
        }
    }

    @Override
    public void onDestroy() {
        // Swiped away from Recents (or finished): flag it so the next cold
        // start replays the opening transition. Written synchronously
        // (commit) because the process may die right after.
        if (isFinishing()) {
            getSharedPreferences("noc-desk-session", MODE_PRIVATE).edit()
                    .putBoolean("task_removed", true)
                    .putLong("task_removed_at", System.currentTimeMillis())
                    .commit();
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (getBridge() != null && getBridge().getWebView() != null && getBridge().getWebView().canGoBack()) {
            getBridge().getWebView().goBack();
            return;
        }
        super.onBackPressed();
    }
}

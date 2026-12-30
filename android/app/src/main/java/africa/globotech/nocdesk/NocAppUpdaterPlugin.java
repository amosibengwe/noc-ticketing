package africa.globotech.nocdesk;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.CookieManager;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;

@CapacitorPlugin(name = "NocAppUpdater")
public class NocAppUpdaterPlugin extends Plugin {
    private static final long MAX_APK_BYTES = 100L * 1024L * 1024L;

    @PluginMethod
    public void getLaunchState(PluginCall call) {
        android.content.SharedPreferences prefs = getContext().getSharedPreferences("noc-desk-session", android.content.Context.MODE_PRIVATE);
        boolean taskRemoved = prefs.getBoolean("task_removed", false);
        long taskRemovedAt = prefs.getLong("task_removed_at", 0);
        prefs.edit().remove("task_removed").remove("task_removed_at").apply();
        JSObject result = new JSObject();
        result.put("taskRemoved", taskRemoved);
        result.put("taskRemovedAt", taskRemovedAt);
        call.resolve(result);
    }

    @PluginMethod
    public void clearSessionCookies(PluginCall call) {
        CookieManager manager = CookieManager.getInstance();
        manager.removeAllCookies(removed -> {
            manager.flush();
            call.resolve();
        });
    }

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            JSObject result = new JSObject();
            result.put("versionCode", Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode);
            result.put("versionName", info.versionName == null ? "" : info.versionName);
            call.resolve(result);
        } catch (PackageManager.NameNotFoundException error) {
            call.reject("Unable to read the installed app version");
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String urlText = call.getString("url");
        String expectedSha256 = call.getString("sha256");
        if (urlText == null || expectedSha256 == null || !expectedSha256.matches("(?i)[a-f0-9]{64}")) {
            call.reject("The update download details are invalid");
            return;
        }
        try {
            URL url = new URL(urlText);
            if (!"https".equalsIgnoreCase(url.getProtocol())) {
                call.reject("Updates must be downloaded over HTTPS");
                return;
            }
        } catch (Exception error) {
            call.reject("The update URL is invalid");
            return;
        }

        call.setKeepAlive(true);
        new Thread(() -> downloadAndInstallOnWorker(call, urlText, expectedSha256)).start();
    }

    private void downloadAndInstallOnWorker(PluginCall call, String urlText, String expectedSha256) {
        File apk = new File(getContext().getCacheDir(), "noc-desk-update.apk");
        try {
            URL url = new URL(urlText);
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(30000);
            connection.setInstanceFollowRedirects(false);
            String cookie = CookieManager.getInstance().getCookie(urlText);
            if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);

            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                connection.disconnect();
                reject(call, status == HttpURLConnection.HTTP_UNAUTHORIZED
                    ? "Sign in again before downloading the update"
                    : "The update download failed");
                return;
            }
            long contentLength = connection.getContentLengthLong();
            if (contentLength > MAX_APK_BYTES) {
                connection.disconnect();
                reject(call, "The update file is too large");
                return;
            }

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long total = 0;
            try (InputStream input = connection.getInputStream();
                 FileOutputStream output = new FileOutputStream(apk, false)) {
                byte[] buffer = new byte[16384];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    total += read;
                    if (total > MAX_APK_BYTES) throw new IllegalStateException("The update file is too large");
                    digest.update(buffer, 0, read);
                    output.write(buffer, 0, read);
                }
            } finally {
                connection.disconnect();
            }

            String actualSha256 = toHex(digest.digest());
            if (!MessageDigest.isEqual(
                actualSha256.getBytes(java.nio.charset.StandardCharsets.US_ASCII),
                expectedSha256.toLowerCase(Locale.ROOT).getBytes(java.nio.charset.StandardCharsets.US_ASCII))) {
                throw new IllegalStateException("The update file did not pass its integrity check");
            }
            if (!hasMatchingPackageAndSignature(apk)) {
                throw new IllegalStateException("This is not a newer update signed for the installed NOC Desk app");
            }

            if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
                getActivity().runOnUiThread(() -> {
                    Intent settings = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                    );
                    getActivity().startActivity(settings);
                    resolve(call, true);
                });
                return;
            }

            Uri apkUri = FileProvider.getUriForFile(
                getContext(),
                getContext().getPackageName() + ".fileprovider",
                apk
            );
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(apkUri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().runOnUiThread(() -> {
                getActivity().startActivity(install);
                resolve(call, false);
            });
        } catch (Exception error) {
            reject(call, error.getMessage() == null ? "The update could not be installed" : error.getMessage());
        }
    }

    private boolean hasMatchingPackageAndSignature(File apk) throws Exception {
        PackageManager manager = getContext().getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28
            ? PackageManager.GET_SIGNING_CERTIFICATES
            : PackageManager.GET_SIGNATURES;
        PackageInfo installed = manager.getPackageInfo(getContext().getPackageName(), flags);
        PackageInfo candidate = manager.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        if (candidate == null || !getContext().getPackageName().equals(candidate.packageName)) return false;
        long installedVersion = Build.VERSION.SDK_INT >= 28 ? installed.getLongVersionCode() : installed.versionCode;
        long candidateVersion = Build.VERSION.SDK_INT >= 28 ? candidate.getLongVersionCode() : candidate.versionCode;
        if (candidateVersion <= installedVersion) return false;
        return Arrays.equals(signingDigests(installed), signingDigests(candidate));
    }

    private String[] signingDigests(PackageInfo info) throws Exception {
        android.content.pm.Signature[] signatures;
        if (Build.VERSION.SDK_INT >= 28 && info.signingInfo != null) {
            signatures = info.signingInfo.getApkContentsSigners();
        } else {
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length == 0) return new String[0];
        String[] digests = new String[signatures.length];
        for (int i = 0; i < signatures.length; i++) {
            digests[i] = toHex(MessageDigest.getInstance("SHA-256").digest(signatures[i].toByteArray()));
        }
        Arrays.sort(digests);
        return digests;
    }

    private String toHex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) out.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return out.toString();
    }

    private void resolve(PluginCall call, boolean needsPermission) {
        JSObject result = new JSObject();
        result.put("needsPermission", needsPermission);
        call.setKeepAlive(false);
        call.resolve(result);
    }

    private void reject(PluginCall call, String message) {
        getActivity().runOnUiThread(() -> {
            call.setKeepAlive(false);
            call.reject(message);
        });
    }
}

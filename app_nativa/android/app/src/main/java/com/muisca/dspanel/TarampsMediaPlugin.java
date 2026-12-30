package com.muisca.dspanel;

import android.app.SearchManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.media.MediaDescription;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSession;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "TarampsMedia")
public class TarampsMediaPlugin extends Plugin {

    private static final String PKG_YTM = "com.google.android.apps.youtube.music";
    private static final String PKG_YT = "com.google.android.youtube";
    private int selectedSessionIndex = 0;

    private boolean isNotificationAccessGranted(Context ctx) {
        String flat = Settings.Secure.getString(ctx.getContentResolver(), "enabled_notification_listeners");
        return flat != null && flat.contains(ctx.getPackageName());
    }

    private List<MediaController> getControllers() {
        Context ctx = getContext();
        if (ctx == null || !isNotificationAccessGranted(ctx)) return new ArrayList<>();
        try {
            MediaSessionManager msm = (MediaSessionManager) ctx.getSystemService(Context.MEDIA_SESSION_SERVICE);
            ComponentName cn = new ComponentName(ctx, TarampsMediaListenerService.class);
            List<MediaController> list = msm.getActiveSessions(cn);
            return list != null ? list : new ArrayList<>();
        } catch (Exception e) {
            return new ArrayList<>();
        }
    }

    private MediaController pickController(List<MediaController> list) {
        if (list == null || list.isEmpty()) return null;
        // Si hay uno reproduciendo activamente, darle prioridad si el índice no fue cambiado manualmente
        if (selectedSessionIndex >= list.size()) selectedSessionIndex = 0;
        MediaController chosen = list.get(selectedSessionIndex);
        PlaybackState ps = chosen.getPlaybackState();
        if (ps != null && ps.getState() == PlaybackState.STATE_PLAYING) return chosen;
        for (int i = 0; i < list.size(); i++) {
            PlaybackState st = list.get(i).getPlaybackState();
            if (st != null && st.getState() == PlaybackState.STATE_PLAYING) {
                selectedSessionIndex = i;
                return list.get(i);
            }
        }
        return chosen;
    }

    private String bitmapToDataUrl(Bitmap bmp, int maxSize) {
        if (bmp == null) return "";
        try {
            int w = bmp.getWidth(), h = bmp.getHeight();
            if (w > maxSize || h > maxSize) {
                float ratio = Math.min((float) maxSize / w, (float) maxSize / h);
                bmp = Bitmap.createScaledBitmap(bmp, Math.max(1, Math.round(w * ratio)), Math.max(1, Math.round(h * ratio)), true);
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, 78, baos);
            return "data:image/jpeg;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) {
            return "";
        }
    }

    private String friendlyAppName(String pkg) {
        if (pkg == null) return "";
        if (pkg.contains("youtube.music")) return "YT Music";
        if (pkg.contains("youtube")) return "YouTube";
        if (pkg.contains("spotify")) return "Spotify";
        String[] parts = pkg.split("\\.");
        return parts.length > 0 ? parts[parts.length - 1].toUpperCase() : pkg;
    }

    private boolean isPackageInstalled(Context ctx, String pkg) {
        try {
            ctx.getPackageManager().getPackageInfo(pkg, 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    @PluginMethod
    public void getState(PluginCall call) {
        Context ctx = getContext();
        JSObject res = new JSObject();
        boolean granted = ctx != null && isNotificationAccessGranted(ctx);
        res.put("granted", granted);
        if (!granted) {
            res.put("active", false);
            call.resolve(res);
            return;
        }

        List<MediaController> list = getControllers();
        res.put("sessionCount", list.size());
        MediaController mc = pickController(list);
        if (mc == null) {
            res.put("active", false);
            call.resolve(res);
            return;
        }

        res.put("active", true);
        res.put("packageName", mc.getPackageName());
        res.put("app", friendlyAppName(mc.getPackageName()));

        PlaybackState ps = mc.getPlaybackState();
        boolean playing = ps != null && ps.getState() == PlaybackState.STATE_PLAYING;
        res.put("playing", playing);

        long position = 0L;
        long activeQueueId = MediaSession.QueueItem.UNKNOWN_ID;
        if (ps != null) {
            position = ps.getPosition();
            if (playing && ps.getLastPositionUpdateTime() > 0) {
                long elapsed = SystemClock.elapsedRealtime() - ps.getLastPositionUpdateTime();
                float speed = ps.getPlaybackSpeed() > 0f ? ps.getPlaybackSpeed() : 1f;
                position += (long) (elapsed * speed);
            }
            activeQueueId = ps.getActiveQueueItemId();
        }
        res.put("position", Math.max(0L, position));

        MediaMetadata meta = mc.getMetadata();
        String curTitle = "";
        if (meta != null) {
            curTitle = meta.getString(MediaMetadata.METADATA_KEY_TITLE);
            if (curTitle == null) curTitle = meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE);
            String artist = meta.getString(MediaMetadata.METADATA_KEY_ARTIST);
            if (artist == null) artist = meta.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST);
            if (artist == null) artist = meta.getString(MediaMetadata.METADATA_KEY_AUTHOR);
            long duration = meta.getLong(MediaMetadata.METADATA_KEY_DURATION);

            res.put("title", curTitle != null ? curTitle : "");
            res.put("artist", artist != null ? artist : "");
            res.put("duration", Math.max(0L, duration));

            String art = "";
            Bitmap bmp = meta.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART);
            if (bmp == null) bmp = meta.getBitmap(MediaMetadata.METADATA_KEY_ART);
            if (bmp == null) bmp = meta.getBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON);
            if (bmp != null) {
                art = bitmapToDataUrl(bmp, 160);
            } else {
                String uri = meta.getString(MediaMetadata.METADATA_KEY_ALBUM_ART_URI);
                if (uri == null) uri = meta.getString(MediaMetadata.METADATA_KEY_ART_URI);
                if (uri == null) uri = meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI);
                if (uri != null && uri.startsWith("http")) art = uri;
            }
            res.put("art", art);
        } else {
            res.put("title", "");
            res.put("artist", "");
            res.put("duration", 0);
            res.put("art", "");
        }

        // Cola de reproducción con miniaturas + cálculo de siguiente canción
        JSArray qArr = new JSArray();
        String nextTitle = "";
        try {
            List<MediaSession.QueueItem> queue = mc.getQueue();
            if (queue != null && !queue.isEmpty()) {
                int activeIdx = -1;
                for (int i = 0; i < queue.size() && i < 40; i++) {
                    MediaSession.QueueItem qi = queue.get(i);
                    if (qi == null) continue;
                    MediaDescription d = qi.getDescription();
                    if (d == null) continue;
                    String t = d.getTitle() != null ? d.getTitle().toString() : "";
                    String sub = d.getSubtitle() != null ? d.getSubtitle().toString() : "";
                    boolean isAct = (qi.getQueueId() == activeQueueId) || (!t.isEmpty() && t.equals(curTitle) && activeIdx < 0);
                    if (isAct) activeIdx = i;

                    String qArt = "";
                    if (d.getIconUri() != null && d.getIconUri().toString().startsWith("http")) {
                        qArt = d.getIconUri().toString();
                    } else if (d.getIconBitmap() != null) {
                        qArt = bitmapToDataUrl(d.getIconBitmap(), 96);
                    }

                    JSObject qObj = new JSObject();
                    qObj.put("id", qi.getQueueId());
                    qObj.put("title", t);
                    qObj.put("artist", sub);
                    qObj.put("art", qArt);
                    qObj.put("active", isAct);
                    qArr.put(qObj);
                }
                if (activeIdx >= 0 && activeIdx + 1 < queue.size()) {
                    MediaDescription nd = queue.get(activeIdx + 1).getDescription();
                    if (nd != null && nd.getTitle() != null) nextTitle = nd.getTitle().toString();
                }
            }
        } catch (Exception ignored) {}
        res.put("queue", qArr);
        res.put("nextTitle", nextTitle);
        call.resolve(res);
    }

    @PluginMethod
    public void playPause(PluginCall call) {
        MediaController mc = pickController(getControllers());
        if (mc != null) {
            PlaybackState ps = mc.getPlaybackState();
            if (ps != null && ps.getState() == PlaybackState.STATE_PLAYING) {
                mc.getTransportControls().pause();
            } else {
                mc.getTransportControls().play();
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void next(PluginCall call) {
        MediaController mc = pickController(getControllers());
        if (mc != null) mc.getTransportControls().skipToNext();
        call.resolve();
    }

    @PluginMethod
    public void prev(PluginCall call) {
        MediaController mc = pickController(getControllers());
        if (mc != null) mc.getTransportControls().skipToPrevious();
        call.resolve();
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        MediaController mc = pickController(getControllers());
        Double posD = call.getDouble("position", 0.0);
        long posMs = posD != null ? Math.max(0L, Math.round(posD)) : 0L;
        if (mc != null) {
            mc.getTransportControls().seekTo(posMs);
        }
        call.resolve();
    }

    @PluginMethod
    public void skipToQueueItem(PluginCall call) {
        MediaController mc = pickController(getControllers());
        String idStr = call.getString("id", "0");
        if (mc != null && idStr != null) {
            try {
                mc.getTransportControls().skipToQueueItem(Long.parseLong(idStr));
            } catch (Exception ignored) {}
        }
        call.resolve();
    }

    @PluginMethod
    public void switchSession(PluginCall call) {
        List<MediaController> list = getControllers();
        if (!list.isEmpty()) selectedSessionIndex = (selectedSessionIndex + 1) % list.size();
        call.resolve();
    }

    @PluginMethod
    public void openPermissionSettings(PluginCall call) {
        Context ctx = getContext();
        if (ctx != null) {
            Intent i = new Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS");
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        }
        call.resolve();
    }

    @PluginMethod
    public void openApp(PluginCall call) {
        Context ctx = getContext();
        String pkg = call.getString("packageName", PKG_YTM);
        if (ctx != null && pkg != null) {
            Intent launch = ctx.getPackageManager().getLaunchIntentForPackage(pkg);
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(launch);
            } else {
                String webUrl = pkg.contains("music") ? "https://music.youtube.com" : "https://www.youtube.com";
                Intent web = new Intent(Intent.ACTION_VIEW, Uri.parse(webUrl));
                web.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(web);
            }
        }
        call.resolve();
    }

    /* =========================================================================
       MOTOR DE BÚSQUEDA REAL DE YOUTUBE (youtubei/v1/search cliente WEB)
       Entiende exactamente "el video del amor Thanos" (canción + canal + typos)
       ========================================================================= */
    private List<JSObject> queryYouTubeInnerTubeWeb(String query) {
        List<JSObject> out = new ArrayList<>();
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://www.youtube.com/youtubei/v1/search?prettyPrint=false");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(7000);
            conn.setReadTimeout(7000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setRequestProperty("Accept-Language", "es-419,es;q=0.9,en;q=0.8");
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
            conn.setRequestProperty("Origin", "https://www.youtube.com");

            JSONObject client = new JSONObject();
            client.put("clientName", "WEB");
            client.put("clientVersion", "2.20240726.00.00");
            client.put("hl", "es");
            client.put("gl", "DO");

            JSONObject context = new JSONObject();
            context.put("client", client);

            JSONObject payload = new JSONObject();
            payload.put("context", context);
            payload.put("query", query);

            byte[] bodyBytes = payload.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bodyBytes);
            }

            InputStream is = conn.getResponseCode() < 400 ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) return out;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }

            JSONObject root = new JSONObject(sb.toString());
            List<JSONObject> renderers = new ArrayList<>();
            collectVideoRenderers(root, renderers);

            List<String> seenIds = new ArrayList<>();
            for (JSONObject vr : renderers) {
                String vid = vr.optString("videoId", "");
                if (vid.length() != 11 || seenIds.contains(vid)) continue;
                seenIds.add(vid);

                String title = extractRunsText(vr.optJSONObject("title"));
                if (title.isEmpty()) continue;

                String channel = extractRunsText(vr.optJSONObject("ownerText"));
                if (channel.isEmpty()) channel = extractRunsText(vr.optJSONObject("longBylineText"));
                if (channel.isEmpty()) channel = extractRunsText(vr.optJSONObject("shortBylineText"));

                String length = extractRunsText(vr.optJSONObject("lengthText"));
                String subInfo = channel;
                if (!length.isEmpty()) subInfo = subInfo.isEmpty() ? length : (subInfo + " · " + length);

                String thumb = "https://i.ytimg.com/vi/" + vid + "/hqdefault.jpg";

                JSObject item = new JSObject();
                item.put("videoId", vid);
                item.put("title", title);
                item.put("channel", subInfo.isEmpty() ? "YouTube" : subInfo);
                item.put("thumb", thumb);
                item.put("art", thumb);
                out.add(item);
                if (out.size() >= 18) break;
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return out;
    }

    private void collectVideoRenderers(Object node, List<JSONObject> out) {
        if (node == null || out.size() >= 25) return;
        if (node instanceof JSONObject) {
            JSONObject obj = (JSONObject) node;
            if (obj.has("videoRenderer")) {
                JSONObject vr = obj.optJSONObject("videoRenderer");
                if (vr != null) out.add(vr);
            }
            if (obj.has("compactVideoRenderer")) {
                JSONObject cvr = obj.optJSONObject("compactVideoRenderer");
                if (cvr != null) out.add(cvr);
            }
            JSONArray names = obj.names();
            if (names != null) {
                for (int i = 0; i < names.length(); i++) {
                    String k = names.optString(i);
                    collectVideoRenderers(obj.opt(k), out);
                }
            }
        } else if (node instanceof JSONArray) {
            JSONArray arr = (JSONArray) node;
            for (int i = 0; i < arr.length(); i++) {
                collectVideoRenderers(arr.opt(i), out);
            }
        }
    }

    private String extractRunsText(JSONObject obj) {
        if (obj == null) return "";
        if (obj.has("simpleText")) return obj.optString("simpleText", "");
        JSONArray runs = obj.optJSONArray("runs");
        if (runs != null) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < runs.length(); i++) {
                JSONObject r = runs.optJSONObject(i);
                if (r != null) sb.append(r.optString("text", ""));
            }
            return sb.toString().trim();
        }
        return "";
    }

    /* Respaldo HTML scrape de YouTube si InnerTube fallara por red */
    private List<JSObject> queryYouTubeHtmlFallback(String query) {
        List<JSObject> out = new ArrayList<>();
        HttpURLConnection conn = null;
        try {
            String u = "https://www.youtube.com/results?search_query=" + URLEncoder.encode(query, "UTF-8");
            conn = (HttpURLConnection) new URL(u).openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(6000);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36");
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            Matcher m = Pattern.compile("\"videoRenderer\":\\{\"videoId\":\"([a-zA-Z0-9_-]{11})\".*?\"title\":\\{\"runs\":\\[\\{\"text\":\"([^\"]+)\"").matcher(sb.toString());
            List<String> seen = new ArrayList<>();
            while (m.find() && out.size() < 15) {
                String vid = m.group(1);
                String title = m.group(2).replace("\\u0026", "&");
                if (seen.contains(vid)) continue;
                seen.add(vid);
                String thumb = "https://i.ytimg.com/vi/" + vid + "/hqdefault.jpg";
                JSObject item = new JSObject();
                item.put("videoId", vid);
                item.put("title", title);
                item.put("channel", "YouTube");
                item.put("thumb", thumb);
                item.put("art", thumb);
                out.add(item);
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return out;
    }

    @PluginMethod
    public void searchYouTube(PluginCall call) {
        final String query = call.getString("query", "").trim();
        if (query.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("items", new JSArray());
            call.resolve(empty);
            return;
        }
        new Thread(() -> {
            List<JSObject> items = queryYouTubeInnerTubeWeb(query);
            if (items.isEmpty()) {
                items = queryYouTubeHtmlFallback(query);
            }
            JSArray arr = new JSArray();
            for (JSObject it : items) arr.put(it);
            JSObject res = new JSObject();
            res.put("items", arr);
            call.resolve(res);
        }).start();
    }

    @PluginMethod
    public void searchYoutube(PluginCall call) {
        searchYouTube(call);
    }

    /* Lanza un videoId real garantizando que se abra y empiece a sonar */
    private boolean launchVideoUri(Context ctx, String videoId, String target) {
        if (ctx == null || videoId == null || videoId.isEmpty()) return false;
        boolean wantYtm = "ytm".equalsIgnoreCase(target);

        // 1) Si pide YT Music y está instalada, abrir directo en YT Music con watch?v=
        if (wantYtm && isPackageInstalled(ctx, PKG_YTM)) {
            try {
                Uri ytmUri = Uri.parse("https://music.youtube.com/watch?v=" + videoId);
                Intent i = new Intent(Intent.ACTION_VIEW, ytmUri);
                i.setPackage(PKG_YTM);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                return true;
            } catch (Exception ignored) {}
        }

        // 2) Abrir en app oficial de YouTube (soporta vnd.youtube y https://www.youtube.com/watch?v=)
        if (isPackageInstalled(ctx, PKG_YT)) {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/watch?v=" + videoId));
                i.setPackage(PKG_YT);
                i.putExtra("force_fullscreen", false);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                return true;
            } catch (Exception ignored) {}
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("vnd.youtube:" + videoId));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                return true;
            } catch (Exception ignored) {}
        }

        // 3) Si YT Music está instalada aunque pidió YT (o viceversa)
        if (isPackageInstalled(ctx, PKG_YTM)) {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("https://music.youtube.com/watch?v=" + videoId));
                i.setPackage(PKG_YTM);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                return true;
            } catch (Exception ignored) {}
        }

        // 4) Fallback universal sin paquete fijo (abre el navegador o app predeterminada)
        try {
            String url = wantYtm
                ? ("https://music.youtube.com/watch?v=" + videoId)
                : ("https://www.youtube.com/watch?v=" + videoId);
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @PluginMethod
    public void playVideoId(PluginCall call) {
        Context ctx = getContext();
        String vid = call.getString("videoId", "").trim();
        String target = call.getString("target", call.getString("app", "yt"));
        boolean ok = launchVideoUri(ctx, vid, target);
        JSObject res = new JSObject();
        res.put("ok", ok);
        call.resolve(res);
    }

    @PluginMethod
    public void searchAndPlay(PluginCall call) {
        final Context ctx = getContext();
        final String query = call.getString("query", "").trim();
        final String target = call.getString("target", call.getString("app", "yt"));
        if (ctx == null || query.isEmpty()) {
            call.resolve();
            return;
        }
        // Si no traía videoId, resolver el primer video real en segundo plano y reproducirlo directo
        new Thread(() -> {
            List<JSObject> found = queryYouTubeInnerTubeWeb(query);
            if (found.isEmpty()) found = queryYouTubeHtmlFallback(query);
            if (!found.isEmpty()) {
                String firstVid = found.get(0).optString("videoId", "");
                if (!firstVid.isEmpty() && launchVideoUri(ctx, firstVid, target)) {
                    JSObject res = new JSObject();
                    res.put("ok", true);
                    res.put("videoId", firstVid);
                    call.resolve(res);
                    return;
                }
            }
            // Último respaldo: Intent de búsqueda de Android
            try {
                String pkg = "ytm".equalsIgnoreCase(target) && isPackageInstalled(ctx, PKG_YTM) ? PKG_YTM : PKG_YT;
                Intent s = new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH);
                s.setPackage(pkg);
                s.putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*");
                s.putExtra(SearchManager.QUERY, query);
                s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(s);
            } catch (Exception e) {
                try {
                    Intent w = new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/results?search_query=" + Uri.encode(query)));
                    w.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(w);
                } catch (Exception ignored) {}
            }
            call.resolve();
        }).start();
    }
}
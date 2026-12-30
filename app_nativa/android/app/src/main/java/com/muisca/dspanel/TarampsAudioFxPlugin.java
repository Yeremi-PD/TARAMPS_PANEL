package com.muisca.dspanel;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.media.AudioPlaybackConfiguration;
import android.media.audiofx.AudioEffect;
import android.media.audiofx.BassBoost;
import android.media.audiofx.DynamicsProcessing;
import android.media.audiofx.Equalizer;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "TarampsAudioFx")
public class TarampsAudioFxPlugin extends Plugin {

    private static final String TAG = "TarampsAudioFx";
    private static final float[] EQ15_FREQS = new float[]{
        25f, 40f, 63f, 100f, 160f, 250f, 400f, 630f,
        1000f, 1600f, 2500f, 4000f, 6300f, 10000f, 16000f
    };

    private static final Pattern PAT_SESSION_DEC = Pattern.compile(
        "(?:session(?:Id)?|audioSessionId)\\s*[=:]\\s*(\\d+)", Pattern.CASE_INSENSITIVE
    );
    private static final Pattern PAT_AF_TRACK = Pattern.compile(
        "^\\s*\\d+\\s+(?:yes|no|active)?\\s+\\d+\\s+\\d+\\s+\\d+\\s+0x[0-9a-fA-F]+\\s+(\\d+)\\b"
    );

    private Equalizer globalEq = null;
    private BassBoost globalBass = null;
    private final Map<Integer, DynamicsProcessing> sessionDps = new HashMap<>();
    private final Map<Integer, float[]> sessionLastGains = new HashMap<>();
    private final Map<Integer, Float> sessionLastPostSub = new HashMap<>();
    private final Map<Integer, Equalizer> sessionEqs = new HashMap<>();

    // Estado volátil leído por el hilo DSP sin bloquear el puente de Capacitor
    private volatile float[] targetBands = new float[15];
    private volatile float targetSubDb = 0f;
    private volatile boolean isEnabled = true;

    private boolean receiverRegistered = false;
    private volatile String lastDiag = "init";

    private AudioManager audioManager = null;
    private AudioManager.AudioPlaybackCallback playbackCallback = null;

    // Hilos separados: 1 para aplicar DSP en tiempo real (< 2 ms) y 1 para escaneo DUMP
    private HandlerThread fxThread = null;
    private Handler fxHandler = null;
    private final AtomicBoolean applyPending = new AtomicBoolean(false);

    private final ExecutorService scanExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean scanRunning = new AtomicBoolean(false);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile long lastScanMs = 0;

    // Solo re-escanea si suena música y TODAVÍA no hay sesiones activas enganchadas
    private final Runnable watchdogScanner = new Runnable() {
        @Override
        public void run() {
            if (isEnabled && audioManager != null && audioManager.isMusicActive()) {
                if (getActiveSessionCount() == 0) {
                    triggerDeepSessionScan(false);
                }
            }
            mainHandler.postDelayed(this, 5000);
        }
    };

    private final Runnable applyDspTask = new Runnable() {
        @Override
        public void run() {
            applyPending.set(false);
            applyEverywhereInternal();
        }
    };

    private final BroadcastReceiver sessionReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            String action = intent.getAction();
            final int sid = intent.getIntExtra(AudioEffect.EXTRA_AUDIO_SESSION, -1);
            if (sid <= 0 || fxHandler == null) return;

            fxHandler.post(() -> {
                if (AudioEffect.ACTION_OPEN_AUDIO_EFFECT_CONTROL_SESSION.equals(action)) {
                    attachSessionFx(sid);
                    if (isEnabled) applyToSession(sid, targetBands, targetSubDb);
                } else if (AudioEffect.ACTION_CLOSE_AUDIO_EFFECT_CONTROL_SESSION.equals(action)) {
                    releaseSessionFx(sid);
                }
            });
        }
    };

    @Override
    public void load() {
        super.load();
        fxThread = new HandlerThread("TarampsDspRealtime", Thread.MAX_PRIORITY);
        fxThread.start();
        fxHandler = new Handler(fxThread.getLooper());

        Context ctx = getContext();
        if (ctx != null) {
            audioManager = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);

            if (!receiverRegistered) {
                IntentFilter filter = new IntentFilter();
                filter.addAction(AudioEffect.ACTION_OPEN_AUDIO_EFFECT_CONTROL_SESSION);
                filter.addAction(AudioEffect.ACTION_CLOSE_AUDIO_EFFECT_CONTROL_SESSION);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    ctx.registerReceiver(sessionReceiver, filter, Context.RECEIVER_EXPORTED);
                } else {
                    ctx.registerReceiver(sessionReceiver, filter);
                }
                receiverRegistered = true;
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioManager != null) {
                playbackCallback = new AudioManager.AudioPlaybackCallback() {
                    @Override
                    public void onPlaybackConfigChanged(List<AudioPlaybackConfiguration> configs) {
                        super.onPlaybackConfigChanged(configs);
                        // Escanear inmediatamente cuando YouTube abre un nuevo stream
                        triggerDeepSessionScan(true);
                    }
                };
                audioManager.registerAudioPlaybackCallback(playbackCallback, mainHandler);
            }
        }
        fxHandler.post(this::ensureGlobalFx);
        triggerDeepSessionScan(true);
        mainHandler.postDelayed(watchdogScanner, 3000);
    }

    private int getActiveSessionCount() {
        return sessionDps.size() + sessionEqs.size();
    }

    private void scheduleApply() {
        if (fxHandler != null && applyPending.compareAndSet(false, true)) {
            fxHandler.post(applyDspTask);
        }
    }

    private boolean hasDumpPermission() {
        Context ctx = getContext();
        return ctx != null && ctx.checkSelfPermission(android.Manifest.permission.DUMP) == PackageManager.PERMISSION_GRANTED;
    }

    private void triggerDeepSessionScan(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && (now - lastScanMs < 2500)) return;
        if (!scanRunning.compareAndSet(false, true)) return;
        lastScanMs = now;

        scanExecutor.execute(() -> {
            try {
                Set<Integer> discovered = new HashSet<>();

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioManager != null) {
                    try {
                        List<AudioPlaybackConfiguration> cfgs = audioManager.getActivePlaybackConfigurations();
                        Method mSid = AudioPlaybackConfiguration.class.getMethod("getAudioSessionId");
                        for (AudioPlaybackConfiguration c : cfgs) {
                            Object val = mSid.invoke(c);
                            if (val instanceof Integer && ((Integer) val) > 0) {
                                discovered.add((Integer) val);
                            }
                        }
                    } catch (Exception ignored) {}
                }

                if (hasDumpPermission()) {
                    // Solo leemos media.audio_flinger primero (es 5x más rápido que "audio")
                    discovered.addAll(parseServiceDump("media.audio_flinger"));
                    if (discovered.isEmpty()) {
                        discovered.addAll(parseServiceDump("audio"));
                    }
                }

                if (!discovered.isEmpty() && fxHandler != null) {
                    fxHandler.post(() -> {
                        boolean addedNew = false;
                        float[] bandsSnap = targetBands;
                        float subSnap = targetSubDb;
                        for (Integer sid : discovered) {
                            if (sid != null && sid > 0 && !sessionDps.containsKey(sid) && !sessionEqs.containsKey(sid)) {
                                if (attachSessionFx(sid)) {
                                    applyToSession(sid, bandsSnap, subSnap);
                                    addedNew = true;
                                }
                            }
                        }
                        if (addedNew) {
                            lastDiag = "YouTube EQ Tiempo Real (sesiones=" + getActiveSessionCount() + ")";
                            Log.d(TAG, lastDiag);
                        }
                    });
                } else if (!hasDumpPermission()) {
                    lastDiag = "Falta permiso ADB DUMP";
                }
            } finally {
                scanRunning.set(false);
            }
        });
    }

    private Set<Integer> parseServiceDump(String serviceName) {
        Set<Integer> out = new HashSet<>();
        ParcelFileDescriptor[] pipe = null;
        try {
            Class<?> sm = Class.forName("android.os.ServiceManager");
            Method getService = sm.getMethod("getService", String.class);
            Object binderObj = getService.invoke(null, serviceName);
            if (!(binderObj instanceof android.os.IBinder)) return out;
            android.os.IBinder binder = (android.os.IBinder) binderObj;

            pipe = ParcelFileDescriptor.createPipe();
            final ParcelFileDescriptor readSide = pipe[0];
            final ParcelFileDescriptor writeSide = pipe[1];

            Thread dumpThread = new Thread(() -> {
                try {
                    binder.dump(writeSide.getFileDescriptor(), new String[]{});
                } catch (Exception ignored) {
                } finally {
                    try { writeSide.close(); } catch (Exception ignored) {}
                }
            });
            dumpThread.start();

            try (BufferedReader br = new BufferedReader(new InputStreamReader(new ParcelFileDescriptor.AutoCloseInputStream(readSide)))) {
                String line;
                while ((line = br.readLine()) != null) {
                    Matcher m1 = PAT_SESSION_DEC.matcher(line);
                    while (m1.find()) {
                        try {
                            int sid = Integer.parseInt(m1.group(1));
                            if (sid > 0 && sid < 10000000) out.add(sid);
                        } catch (Exception ignored) {}
                    }
                    Matcher m2 = PAT_AF_TRACK.matcher(line);
                    if (m2.find()) {
                        try {
                            int sid = Integer.parseInt(m2.group(1));
                            if (sid > 0 && sid < 10000000) out.add(sid);
                        } catch (Exception ignored) {}
                    }
                }
            }
            dumpThread.join(600);
        } catch (Exception ignored) {
        } finally {
            if (pipe != null) {
                try { pipe[0].close(); } catch (Exception ignored) {}
                try { pipe[1].close(); } catch (Exception ignored) {}
            }
        }
        return out;
    }

    private float sampleGainAtHz(float hz, float[] bands) {
        if (hz <= EQ15_FREQS[0]) return bands[0];
        if (hz >= EQ15_FREQS[14]) return bands[14];
        for (int i = 0; i < 14; i++) {
            float f0 = EQ15_FREQS[i], f1 = EQ15_FREQS[i + 1];
            if (hz >= f0 && hz <= f1) {
                double t = (Math.log(hz) - Math.log(f0)) / (Math.log(f1) - Math.log(f0));
                return (float) (bands[i] + t * (bands[i + 1] - bands[i]));
            }
        }
        return 0f;
    }

    private void ensureGlobalFx() {
        // Si ya tenemos sesiones directas con DynamicsProcessing, evitamos tocar globalEq innecesariamente
        if (globalEq == null) {
            try {
                globalEq = new Equalizer(100000, 0);
                globalEq.setEnabled(isEnabled);
            } catch (Exception e) {
                globalEq = null;
            }
        }
        if (globalBass == null) {
            try {
                globalBass = new BassBoost(100000, 0);
                globalBass.setEnabled(isEnabled);
            } catch (Exception ignored) {
                globalBass = null;
            }
        }
    }

    private boolean attachSessionFx(int sid) {
        if (sid <= 0) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && !sessionDps.containsKey(sid)) {
            try {
                DynamicsProcessing.Config cfg = new DynamicsProcessing.Config.Builder(
                    DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
                    2, true, 15, false, 0, true, 2, false
                ).build();
                DynamicsProcessing dp = new DynamicsProcessing(Integer.MAX_VALUE, sid, cfg);
                dp.setEnabled(isEnabled);
                sessionDps.put(sid, dp);
                float[] cache = new float[15];
                Arrays.fill(cache, Float.NaN);
                sessionLastGains.put(sid, cache);
                sessionLastPostSub.put(sid, Float.NaN);
                return true;
            } catch (Exception ignored) {}
        }
        if (!sessionEqs.containsKey(sid)) {
            try {
                Equalizer eq = new Equalizer(Integer.MAX_VALUE, sid);
                eq.setEnabled(isEnabled);
                sessionEqs.put(sid, eq);
                return true;
            } catch (Exception ignored) {}
        }
        return false;
    }

    private void releaseSessionFx(int sid) {
        sessionLastGains.remove(sid);
        sessionLastPostSub.remove(sid);
        DynamicsProcessing dp = sessionDps.remove(sid);
        if (dp != null) {
            try { dp.setEnabled(false); dp.release(); } catch (Exception ignored) {}
        }
        Equalizer eq = sessionEqs.remove(sid);
        if (eq != null) {
            try { eq.setEnabled(false); eq.release(); } catch (Exception ignored) {}
        }
    }

    private void applyCurveToEqualizer(Equalizer eq, float[] bands, float subDb) {
        if (eq == null) return;
        if (eq.getEnabled() != isEnabled) eq.setEnabled(isEnabled);
        if (!isEnabled) return;

        short numBands = eq.getNumberOfBands();
        short[] range = eq.getBandLevelRange();
        short minMb = range[0], maxMb = range[1];
        float maxScale = Math.max(Math.abs((float) minMb), Math.abs((float) maxMb));

        for (short b = 0; b < numBands; b++) {
            float centerHz = eq.getCenterFreq(b) / 1000f;
            float db = sampleGainAtHz(centerHz, bands);
            if (centerHz <= 95f) db += subDb;
            else if (centerHz <= 200f) db += subDb * 0.55f;

            float norm = Math.max(-1f, Math.min(1f, db / 12f));
            int mb = Math.round(norm * maxScale);
            if (mb < minMb) mb = minMb;
            if (mb > maxMb) mb = maxMb;
            short targetMb = (short) mb;
            if (eq.getBandLevel(b) != targetMb) {
                eq.setBandLevel(b, targetMb);
            }
        }
    }

    private void applyToSession(int sid, float[] bands, float subDb) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            DynamicsProcessing dp = sessionDps.get(sid);
            if (dp != null) {
                try {
                    if (dp.getEnabled() != isEnabled) dp.setEnabled(isEnabled);
                    if (isEnabled) {
                        float[] last = sessionLastGains.get(sid);
                        if (last == null) {
                            last = new float[15];
                            Arrays.fill(last, Float.NaN);
                            sessionLastGains.put(sid, last);
                        }
                        // DELTA UPDATE: solo actualiza las bandas cuyo valor cambió realmente
                        for (int i = 0; i < 15; i++) {
                            float gain = bands[i] * 1.25f;
                            if (i == 0) gain += subDb * 1.2f;
                            else if (i == 1) gain += subDb * 0.95f;
                            else if (i == 2) gain += subDb * 0.6f;
                            gain = Math.max(-18f, Math.min(18f, gain));

                            if (Float.isNaN(last[i]) || Math.abs(last[i] - gain) > 0.04f) {
                                float cutoff = (i < 14) ? ((EQ15_FREQS[i] + EQ15_FREQS[i + 1]) * 0.5f) : 20000f;
                                dp.setPreEqBandAllChannelsTo(i, new DynamicsProcessing.EqBand(true, cutoff, gain));
                                last[i] = gain;
                            }
                        }
                        float postSub = subDb * 0.9f;
                        Float prevSub = sessionLastPostSub.get(sid);
                        if (prevSub == null || Float.isNaN(prevSub) || Math.abs(prevSub - postSub) > 0.04f) {
                            dp.setPostEqBandAllChannelsTo(0, new DynamicsProcessing.EqBand(true, 110f, postSub));
                            dp.setPostEqBandAllChannelsTo(1, new DynamicsProcessing.EqBand(true, 20000f, 0f));
                            sessionLastPostSub.put(sid, postSub);
                        }
                    }
                } catch (Exception e) {
                    releaseSessionFx(sid);
                    return;
                }
            }
        }
        Equalizer eq = sessionEqs.get(sid);
        if (eq != null) {
            try { applyCurveToEqualizer(eq, bands, subDb); } catch (Exception e) { releaseSessionFx(sid); }
        }
    }

    private void applyEverywhereInternal() {
        float[] bandsSnap = targetBands;
        float subSnap = targetSubDb;

        // Si no tenemos sesiones capturadas, usar Global EQ y disparar un escaneo en background
        if (sessionDps.isEmpty() && sessionEqs.isEmpty()) {
            ensureGlobalFx();
            if (globalEq != null) {
                try { applyCurveToEqualizer(globalEq, bandsSnap, subSnap); } catch (Exception ignored) {}
            }
            if (globalBass != null) {
                try {
                    if (globalBass.getStrengthSupported()) {
                        if (globalBass.getEnabled() != isEnabled) globalBass.setEnabled(isEnabled);
                        if (isEnabled) {
                            int st = subSnap <= -12f ? 0 : Math.max(0, Math.min(1000, Math.round(((subSnap + 15f) / 30f) * 1000f)));
                            globalBass.setStrength((short) st);
                        }
                    }
                } catch (Exception ignored) {}
            }
            if (audioManager != null && audioManager.isMusicActive()) {
                triggerDeepSessionScan(false);
            }
            return;
        }

        // Aplicar solo a las sesiones activas (sin bloquear ni duplicar con globalEq)
        Set<Integer> sids = new HashSet<>();
        sids.addAll(sessionDps.keySet());
        sids.addAll(sessionEqs.keySet());
        for (Integer sid : sids) {
            applyToSession(sid, bandsSnap, subSnap);
        }
    }

    // Métodos Capacitor SIN `synchronized` para responder en 0 ms al puente JS
    @PluginMethod
    public void setEnabled(PluginCall call) {
        isEnabled = call.getBoolean("enabled", true);
        if (isEnabled) triggerDeepSessionScan(false);
        scheduleApply();
        JSObject res = new JSObject();
        res.put("enabled", isEnabled);
        res.put("sessions", getActiveSessionCount());
        res.put("diag", lastDiag);
        call.resolve(res);
    }

    @PluginMethod
    public void setBands(PluginCall call) {
        JSArray arr = call.getArray("bands");
        if (arr != null) {
            float[] next = new float[15];
            for (int i = 0; i < 15; i++) {
                next[i] = (float) arr.optDouble(i, 0.0);
            }
            targetBands = next;
        }
        scheduleApply();
        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @PluginMethod
    public void setSubLevel(PluginCall call) {
        targetSubDb = (float) call.getDouble("db", 0.0).doubleValue();
        scheduleApply();
        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @Override
    protected void handleOnDestroy() {
        mainHandler.removeCallbacks(watchdogScanner);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioManager != null && playbackCallback != null) {
            try { audioManager.unregisterAudioPlaybackCallback(playbackCallback); } catch (Exception ignored) {}
        }
        if (fxHandler != null) {
            fxHandler.post(() -> {
                try { if (globalEq != null) { globalEq.setEnabled(false); globalEq.release(); } } catch (Exception ignored) {}
                try { if (globalBass != null) { globalBass.setEnabled(false); globalBass.release(); } } catch (Exception ignored) {}
                globalEq = null; globalBass = null;
                for (DynamicsProcessing dp : sessionDps.values()) {
                    try { dp.setEnabled(false); dp.release(); } catch (Exception ignored) {}
                }
                for (Equalizer eq : sessionEqs.values()) {
                    try { eq.setEnabled(false); eq.release(); } catch (Exception ignored) {}
                }
                sessionDps.clear();
                sessionEqs.clear();
                sessionLastGains.clear();
                sessionLastPostSub.clear();
            });
        }
        if (fxThread != null) {
            fxThread.quitSafely();
            fxThread = null;
        }
        try {
            if (receiverRegistered && getContext() != null) {
                getContext().unregisterReceiver(sessionReceiver);
                receiverRegistered = false;
            }
        } catch (Exception ignored) {}
        scanExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
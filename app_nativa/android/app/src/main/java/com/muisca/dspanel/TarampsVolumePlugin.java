package com.muisca.dspanel;

import android.content.Context;
import android.media.AudioManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Volumen del SISTEMA (STREAM_MUSIC) 0..100 — no es el Master del DSP (080). */
@CapacitorPlugin(name = "TarampsVolume")
public class TarampsVolumePlugin extends Plugin {

    private AudioManager audio() {
        return (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
    }

    private int toPercent(AudioManager a) {
        int max = a.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        if (max <= 0) return 0;
        return Math.round(a.getStreamVolume(AudioManager.STREAM_MUSIC) * 100f / max);
    }

    @PluginMethod
    public void getVolume(PluginCall call) {
        AudioManager a = audio();
        JSObject r = new JSObject();
        r.put("volume", toPercent(a));
        r.put("current", a.getStreamVolume(AudioManager.STREAM_MUSIC));
        r.put("max", a.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
        call.resolve(r);
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        Integer v = call.getInt("volume");
        if (v == null) {
            call.reject("volume requerido (0..100)");
            return;
        }
        AudioManager a = audio();
        int max = a.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        int level = Math.round(Math.max(0, Math.min(100, v)) * max / 100f);
        a.setStreamVolume(AudioManager.STREAM_MUSIC, level, AudioManager.FLAG_SHOW_UI);
        JSObject r = new JSObject();
        r.put("volume", toPercent(a));
        call.resolve(r);
    }
}

package com.muisca.dspanel;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TarampsVolumePlugin.class);
        registerPlugin(TarampsMediaPlugin.class);
        registerPlugin(TarampsAudioFxPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
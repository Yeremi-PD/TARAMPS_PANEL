#import <Capacitor/Capacitor.h>

CAP_PLUGIN(TarampsVolumePlugin, "TarampsVolume", CAP_PLUGIN_METHOD(getVolume, CAPPluginReturnPromise); CAP_PLUGIN_METHOD(setVolume, CAPPluginReturnPromise);)
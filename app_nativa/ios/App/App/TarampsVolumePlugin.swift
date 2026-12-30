import Capacitor
import AVFoundation
import MediaPlayer

@objc(TarampsVolumePlugin)
public class TarampsVolumePlugin: CAPPlugin {
    private var volumeView: MPVolumeView?

    @objc func getVolume(_ call: CAPPluginCall) {
        let vol = AVAudioSession.sharedInstance().outputVolume
        call.resolve(["value": Int(vol * 100)])
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        guard let value = call.getInt("value") else {
            call.reject("Missing value")
            return
        }
        let clamped = max(0, min(100, value))
        DispatchQueue.main.async {
            if self.volumeView == nil {
                let vv = MPVolumeView(frame: CGRect(x: -1000, y: -1000, width: 1, height: 1))
                vv.isHidden = true
                if let window = UIApplication.shared.windows.first {
                    window.addSubview(vv)
                }
                self.volumeView = vv
            }
            if let slider = self.volumeView?.subviews.first(where: { $0 is UISlider }) as? UISlider {
                slider.value = Float(clamped) / 100.0
            }
            call.resolve()
        }
    }
}
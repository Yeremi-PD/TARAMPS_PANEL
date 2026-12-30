import Foundation
import Capacitor
import MediaPlayer

// FUTURO iOS (requiere Mac + Xcode para compilar): mismo contrato que Android.
// Registrar en AppDelegate / plugins al agregar la plataforma iOS con Capacitor.
// El volumen del sistema en iOS solo se puede fijar por MPVolumeView (muestra HUD).

@objc(TarampsVolumePlugin)
public class TarampsVolumePlugin: CAPPlugin {
    private var volumeView: MPVolumeView?

    private func getVolumeView() -> MPVolumeView {
        if let v = volumeView { return v }
        let v = MPVolumeView(frame: CGRect(x: -1000, y: 0, width: 1, height: 1))
        v.transform = CGAffineTransform(scaleX: 0.0001, y: 0.0001)
        UIApplication.shared.keyWindow?.addSubview(v)
        volumeView = v
        return v
    }

    @objc func getVolume(_ call: CAPPluginCall) {
        let v = Int(round(AVAudioSession.sharedInstance().outputVolume * 100))
        call.resolve(["volume": v])
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        guard let vol = call.getInt("volume") else {
            call.reject("volume requerido (0..100)")
            return
        }
        let clamped = Float(max(0, min(100, vol))) / 100
        DispatchQueue.main.async {
            if let slider = self.getVolumeView().subviews.compactMap({ $0 as? UISlider }).first {
                slider.value = clamped
                slider.sendActions(for: .valueChanged)
            }
            call.resolve(["volume": Int(round(clamped * 100))])
        }
    }
}

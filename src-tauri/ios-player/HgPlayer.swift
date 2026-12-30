import AVFoundation
import UIKit
import WebKit

private func hgOnMain<T>(_ body: @escaping () -> T) -> T {
    if Thread.isMainThread { return body() }
    return DispatchQueue.main.sync(execute: body)
}

final class HgNativePlayer {
    static let shared = HgNativePlayer()
    private var player: AVPlayer?
    private var item: AVPlayerItem?
    private var layer: AVPlayerLayer?
    private var container: UIView?
    private weak var webView: WKWebView?
    private var savedOpaque = true
    private var savedBg: UIColor?
    private var savedScrollOpaque = true
    private var savedScrollBg: UIColor?
    private var webOffset: CGPoint = .zero
    private var fitCover = false
    private var zoom: CGFloat = 1
    private var panX: CGFloat = 0
    private var panY: CGFloat = 0
    private var baseFrame: CGRect = .zero
    private var currentRate: Double = 1

    private func rootView() -> UIView? {
        let scenes = UIApplication.shared.connectedScenes
        for s in scenes {
            guard let ws = s as? UIWindowScene else { continue }
            if let w = ws.windows.first(where: { $0.isKeyWindow }) {
                return w.rootViewController?.view ?? w
            }
        }
        for s in scenes {
            if let ws = s as? UIWindowScene, let w = ws.windows.first {
                return w.rootViewController?.view ?? w
            }
        }
        return nil
    }

    private func findWebView(_ view: UIView) -> WKWebView? {
        if let wv = view as? WKWebView { return wv }
        for sub in view.subviews {
            if let r = findWebView(sub) { return r }
        }
        return nil
    }

    func open(url: String, autoplay: Bool, rate: Double, muted: Bool, volume: Double) -> Bool {
        close()
        guard let root = rootView(), let u = URL(string: url) else { return false }
        currentRate = rate > 0 ? rate : 1
        let box = UIView(frame: root.bounds)
        box.backgroundColor = .black
        box.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        box.isUserInteractionEnabled = false
        box.clipsToBounds = true
        root.insertSubview(box, at: 0)
        container = box
        if let wv = findWebView(root) {
            webView = wv
            savedOpaque = wv.isOpaque
            savedBg = wv.backgroundColor
            savedScrollOpaque = wv.scrollView.isOpaque
            savedScrollBg = wv.scrollView.backgroundColor
            wv.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.isOpaque = false
            wv.scrollView.backgroundColor = .clear
            let conv = root.convert(wv.bounds, from: wv)
            webOffset = conv.origin
        }
        let asset = AVURLAsset(url: u)
        let it = AVPlayerItem(asset: asset)
        it.preferredForwardBufferDuration = 30
        let pl = AVPlayer(playerItem: it)
        pl.automaticallyWaitsToMinimizeStalling = false
        pl.volume = Float(volume)
        pl.isMuted = muted
        item = it
        player = pl
        let lay = AVPlayerLayer(player: pl)
        lay.videoGravity = .resizeAspect
        lay.backgroundColor = UIColor.black.cgColor
        lay.bounds = box.bounds
        lay.position = CGPoint(x: box.bounds.midX, y: box.bounds.midY)
        box.layer.addSublayer(lay)
        layer = lay
        fitCover = false
        zoom = 1
        panX = 0
        panY = 0
        applyTransforms()
        if autoplay { play() } else if currentRate != 1.0 { if #available(iOS 16.0, *) { pl.defaultRate = Float(currentRate) } }
        return true
    }

    func close() {
        player?.pause()
        if let wv = webView {
            wv.isOpaque = savedOpaque
            wv.backgroundColor = savedBg
            wv.scrollView.isOpaque = savedScrollOpaque
            wv.scrollView.backgroundColor = savedScrollBg
        }
        layer?.player = nil
        layer?.removeFromSuperlayer()
        container?.removeFromSuperview()
        webView = nil
        player = nil
        item = nil
        layer = nil
        container = nil
    }

    func play() {
        guard let pl = player else { return }
        let r = Float(currentRate)
        if #available(iOS 16.0, *) { pl.defaultRate = r }
        if r == 1.0 {
            pl.play()
        } else {
            pl.play()
            pl.rate = r
        }
    }

    func pause() { player?.pause() }

    func seek(_ seconds: Double) {
        guard let pl = player else { return }
        let t = CMTime(seconds: seconds, preferredTimescale: 600)
        pl.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func setRate(_ rate: Double) {
        currentRate = rate > 0 ? rate : 1
        guard let pl = player else { return }
        if #available(iOS 16.0, *) { pl.defaultRate = Float(currentRate) }
        if pl.timeControlStatus != .paused { pl.rate = Float(currentRate) }
    }

    func setVolume(_ volume: Double, muted: Bool) {
        guard let pl = player else { return }
        pl.volume = Float(volume)
        pl.isMuted = muted
    }

    func setFit(cover: Bool) {
        fitCover = cover
        layer?.videoGravity = cover ? .resizeAspectFill : .resizeAspect
    }

    func setFrame(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat, scale: CGFloat, pannedX: CGFloat, pannedY: CGFloat) {
        baseFrame = CGRect(x: x + webOffset.x, y: y + webOffset.y, width: max(0, w), height: max(0, h))
        zoom = scale > 0 ? scale : 1
        panX = pannedX
        panY = pannedY
        applyTransforms()
    }

    private func applyTransforms() {
        guard let lay = layer else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        lay.anchorPoint = CGPoint(x: 0.5, y: 0.5)
        lay.bounds = CGRect(origin: .zero, size: baseFrame.size)
        lay.position = CGPoint(x: baseFrame.midX, y: baseFrame.midY)
        lay.setAffineTransform(CGAffineTransform(translationX: panX, y: panY).scaledBy(x: zoom, y: zoom))
        CATransaction.commit()
    }

    func timeSeconds() -> Double {
        guard let pl = player else { return 0 }
        let t = CMTimeGetSeconds(pl.currentTime())
        return t.isFinite ? t : 0
    }

    func durationSeconds() -> Double {
        guard let it = item else { return 0 }
        let d = CMTimeGetSeconds(it.duration)
        return (d.isFinite && d > 0) ? d : 0
    }

    func bufferedSeconds() -> Double {
        guard let it = item, let last = it.loadedTimeRanges.last else { return 0 }
        let r = last.timeRangeValue
        let end = CMTimeGetSeconds(CMTimeAdd(r.start, r.duration))
        return end.isFinite ? end : 0
    }

    func statusCode() -> Int32 {
        guard let it = item else { return 0 }
        switch it.status {
        case .readyToPlay: return 1
        case .failed: return 2
        default: return 0
        }
    }

    func isPlaying() -> Bool {
        guard let pl = player else { return false }
        return pl.timeControlStatus == .playing
    }

    func hasError() -> Bool {
        if item?.error != nil { return true }
        return item?.status == .failed || player?.status == .failed
    }

    func videoWidth() -> Double {
        guard let it = item else { return 0 }
        return Double(it.presentationSize.width)
    }

    func videoHeight() -> Double {
        guard let it = item else { return 0 }
        return Double(it.presentationSize.height)
    }
}

@_cdecl("hg_player_open")
public func hg_player_open(_ url: UnsafePointer<CChar>?, _ autoplay: Int32, _ rate: Double, _ muted: Int32, _ volume: Double) -> Int32 {
    guard let p = url else { return 0 }
    let s = String(cString: p)
    return hgOnMain { HgNativePlayer.shared.open(url: s, autoplay: autoplay != 0, rate: rate, muted: muted != 0, volume: volume) ? 1 : 0 }
}

@_cdecl("hg_player_close")
public func hg_player_close() { hgOnMain { HgNativePlayer.shared.close() } }

@_cdecl("hg_player_play")
public func hg_player_play() { hgOnMain { HgNativePlayer.shared.play() } }

@_cdecl("hg_player_pause")
public func hg_player_pause() { hgOnMain { HgNativePlayer.shared.pause() } }

@_cdecl("hg_player_seek")
public func hg_player_seek(_ seconds: Double) { hgOnMain { HgNativePlayer.shared.seek(seconds) } }

@_cdecl("hg_player_set_rate")
public func hg_player_set_rate(_ rate: Double) { hgOnMain { HgNativePlayer.shared.setRate(rate) } }

@_cdecl("hg_player_set_volume")
public func hg_player_set_volume(_ volume: Double, _ muted: Int32) { hgOnMain { HgNativePlayer.shared.setVolume(volume, muted: muted != 0) } }

@_cdecl("hg_player_set_fit")
public func hg_player_set_fit(_ cover: Int32) { hgOnMain { HgNativePlayer.shared.setFit(cover: cover != 0) } }

@_cdecl("hg_player_set_frame")
public func hg_player_set_frame(_ x: Double, _ y: Double, _ w: Double, _ h: Double, _ scale: Double, _ panX: Double, _ panY: Double) {
    hgOnMain { HgNativePlayer.shared.setFrame(x: CGFloat(x), y: CGFloat(y), w: CGFloat(w), h: CGFloat(h), scale: CGFloat(scale), pannedX: CGFloat(panX), pannedY: CGFloat(panY)) }
}

@_cdecl("hg_player_time")
public func hg_player_time() -> Double { hgOnMain { HgNativePlayer.shared.timeSeconds() } }

@_cdecl("hg_player_duration")
public func hg_player_duration() -> Double { hgOnMain { HgNativePlayer.shared.durationSeconds() } }

@_cdecl("hg_player_buffered")
public func hg_player_buffered() -> Double { hgOnMain { HgNativePlayer.shared.bufferedSeconds() } }

@_cdecl("hg_player_status")
public func hg_player_status() -> Int32 { hgOnMain { HgNativePlayer.shared.statusCode() } }

@_cdecl("hg_player_playing")
public func hg_player_playing() -> Int32 { hgOnMain { HgNativePlayer.shared.isPlaying() ? 1 : 0 } }

@_cdecl("hg_player_error")
public func hg_player_error() -> Int32 { hgOnMain { HgNativePlayer.shared.hasError() ? 1 : 0 } }

@_cdecl("hg_player_width")
public func hg_player_width() -> Double { hgOnMain { HgNativePlayer.shared.videoWidth() } }

@_cdecl("hg_player_height")
public func hg_player_height() -> Double { hgOnMain { HgNativePlayer.shared.videoHeight() } }
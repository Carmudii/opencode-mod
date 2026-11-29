#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit

@MainActor struct ViewHierarchyTextures {
    private var attempts = 0
    private var remainingBytes = 1_048_576

    static func exclusion(_ view: UIView) -> String? {
        if (view as? UITextField)?.isSecureTextEntry == true || (view as? UITextView)?.isSecureTextEntry == true {
            return "secureContent"
        }
        if view is UIVisualEffectView || matches(view, classes: externalViews) || matches(view.layer, classes: externalLayers) {
            return "unsupportedRenderer"
        }
        return nil
    }

    mutating func capture(_ view: UIView, scale: CGFloat, hidden: Bool, excluded: String?) -> Texture {
        if let excluded { return .unavailable(excluded) }
        if hidden { return .unavailable("hidden") }
        let bounds = view.bounds
        guard bounds.width > 0, bounds.height > 0 else { return .unavailable("emptyBounds") }
        guard attempts < 64, remainingBytes > 0 else { return .unavailable("textureBudget") }
        let layer: CALayer
        if view.subviews.isEmpty {
            var budget = 128
            guard Self.renderable(view.layer, budget: &budget) else { return .unavailable("unsupportedRenderer") }
            layer = view.layer
        } else {
            guard let backing = Self.isolatedBacking(view) else { return .unavailable("subviewComposition") }
            layer = backing
        }
        attempts += 1
        let factor = min(scale, 256 / max(bounds.width, bounds.height))
        let width = max(1, min(256, Int(ceil(bounds.width * factor))))
        let height = max(1, min(256, Int(ceil(bounds.height * factor))))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        format.preferredRange = .standard
        let png = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { output in
            let context = output.cgContext
            context.scaleBy(x: CGFloat(width) / bounds.width, y: CGFloat(height) / bounds.height)
            context.translateBy(x: -bounds.minX, y: -bounds.minY)
            layer.render(in: context)
        }
        guard !png.isEmpty, png.count <= remainingBytes else { return .unavailable("textureBudget") }
        remainingBytes -= png.count
        return Texture(kind: "isolated", image: "data:image/png;base64," + png.base64EncodedString(),
                       pixelWidth: width, pixelHeight: height)
    }

    // A plain backing layer can be rasterized separately when every sublayer belongs to a child UIView.
    // The temporary surface shares only original backing pixels and visual properties. It never adopts live sublayers.
    private static func isolatedBacking(_ view: UIView) -> CALayer? {
        let source = view.layer
        guard type(of: source) == CALayer.self, source.mask == nil, source.shadowOpacity == 0,
              source.filters?.isEmpty != false, source.backgroundFilters?.isEmpty != false,
              source.compositingFilter == nil else { return nil }
        let children = view.subviews
        guard children.count <= 512 else { return nil }
        let layers = Set(children.map { ObjectIdentifier($0.layer) })
        guard source.sublayers?.allSatisfy({ layers.contains(ObjectIdentifier($0)) }) != false else { return nil }
        if let contents = source.contents, CFGetTypeID(contents as CFTypeRef) != CGImage.typeID { return nil }
        guard source.contents != nil || source.backgroundColor != nil || source.borderWidth > 0 else { return nil }
        let surface = CALayer()
        surface.bounds = source.bounds
        surface.backgroundColor = source.backgroundColor
        surface.borderWidth = source.borderWidth
        surface.borderColor = source.borderColor
        surface.cornerRadius = source.cornerRadius
        surface.cornerCurve = source.cornerCurve
        surface.maskedCorners = source.maskedCorners
        surface.masksToBounds = source.masksToBounds
        surface.contents = source.contents
        surface.contentsRect = source.contentsRect
        surface.contentsCenter = source.contentsCenter
        surface.contentsGravity = source.contentsGravity
        surface.contentsScale = source.contentsScale
        surface.minificationFilter = source.minificationFilter
        surface.magnificationFilter = source.magnificationFilter
        surface.isGeometryFlipped = source.isGeometryFlipped
        return surface
    }

    private static func renderable(_ layer: CALayer, budget: inout Int) -> Bool {
        guard budget > 0, !matches(layer, classes: externalLayers), layer.compositingFilter == nil,
              layer.filters?.isEmpty != false, layer.backgroundFilters?.isEmpty != false else { return false }
        budget -= 1
        if let mask = layer.mask, !renderable(mask, budget: &budget) { return false }
        return layer.sublayers?.allSatisfy { renderable($0, budget: &budget) } ?? true
    }

    private static let externalViews: Set<String> = ["WKWebView", "GLKView", "MTKView", "SCNView", "SKView"]
    private static let externalLayers: Set<String> = ["CAMetalLayer", "CAEAGLLayer", "AVPlayerLayer", "AVSampleBufferDisplayLayer",
                                                      "AVCaptureVideoPreviewLayer", "CABackdropLayer", "CALayerHost", "CAContextHostLayer",
                                                      "CAEmitterLayer", "CATiledLayer", "CAReplicatorLayer"]
    private static func matches(_ object: NSObject, classes: Set<String>) -> Bool {
        var current: AnyClass? = type(of: object)
        while let type = current {
            if classes.contains(NSStringFromClass(type)) { return true }
            current = class_getSuperclass(type)
        }
        return false
    }
}

extension ViewHierarchyTextures {
    struct Texture: Encodable {
        let kind: String
        var image: String?
        var pixelWidth, pixelHeight: Int?
        var reason: String?
        static func unavailable(_ reason: String) -> Self { Self(kind: "unavailable", reason: reason) }
    }
}
#endif

#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit
import ObjectiveC

public enum InspectorBindingKind: String, Encodable { case creation, usage, property, constraint, modifier }

struct Site {
    let kind: InspectorBindingKind
    let name: String
    let file: String
    let line: Int
    let endLine: Int
    let targetId: String?
}

private var metadataKey: UInt8 = 0
final class Metadata: NSObject {
    let id = UUID().uuidString
    var sites: [Site] = []
    var registeredConstraints: NSHashTable<NSLayoutConstraint>?
    var localPreviewCount = 0
    @MainActor static func of(_ item: AnyObject) -> Metadata {
        if let value = objc_getAssociatedObject(item, &metadataKey) as? Metadata { return value }
        let value = Metadata()
        objc_setAssociatedObject(item, &metadataKey, value, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return value
    }
}

struct EvidenceManifest: Decodable {
    struct Build: Codable { let id: String; let gitRevision: String? }
    struct Entry: Decodable {
        let file, evidence, fingerprint, fileSHA256: String
        let startLine, endLine: Int
    }
    let build: Build
    let entries: [Entry]
    static func load() throws -> Self? {
        guard let url = Bundle.main.url(forResource: "InspectorEvidence", withExtension: "json") else { return nil }
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
    }
    struct Binding: Encodable {
        let kind: InspectorBindingKind
        let name, file: String
        let startLine, endLine: Int
        let fingerprint, evidence, fileSHA256, buildId, instanceId: String
        let targetId: String?
    }
    func bindings(_ metadata: Metadata) -> [Binding] {
        metadata.sites.compactMap { site in
            guard let entry = entries.first(where: {
                $0.file == site.file && $0.startLine == site.line && $0.endLine == site.endLine
            }) else { return nil }
            return Binding(kind: site.kind, name: site.name, file: entry.file,
                           startLine: entry.startLine, endLine: entry.endLine,
                           fingerprint: entry.fingerprint, evidence: entry.evidence,
                           fileSHA256: entry.fileSHA256, buildId: build.id,
                           instanceId: metadata.id, targetId: site.targetId)
        }
    }
}

public extension OpenCodeInspector {
    @MainActor static func register(_ view: UIView, _ kind: InspectorBindingKind, _ name: String,
                                    constraint: NSLayoutConstraint? = nil, file: String = #fileID,
                                    line: Int = #line, endLine: Int? = nil) {
        let site = Site(kind: kind, name: name, file: file, line: line, endLine: endLine ?? line,
                        targetId: constraint.map { Metadata.of($0).id })
        let meta = Metadata.of(view)
        if let constraint {
            if meta.registeredConstraints == nil { meta.registeredConstraints = .weakObjects() }
            meta.registeredConstraints?.add(constraint)
        }
        meta.sites.removeAll { $0.kind == kind && $0.name == name && $0.targetId == site.targetId }
        meta.sites.append(site)
    }

    /// Preview a writable UIKit property from a local debug control.
    @MainActor static func preview<View: UIView, Value: Equatable>(
        _ view: View, property: ReferenceWritableKeyPath<View, Value>, value: Value
    ) -> @MainActor () -> Void {
        let previous = view[keyPath: property]
        view[keyPath: property] = value
        let metadata = Metadata.of(view)
        metadata.localPreviewCount += 1
        var used = false
        return { [weak view] in
            guard !used else { return }
            used = true
            metadata.localPreviewCount -= 1
            if let view, view[keyPath: property] == value { view[keyPath: property] = previous }
        }
    }

    /// Apply a transient constant and return an explicit, single-use undo action.
    @MainActor static func preview(_ constraint: NSLayoutConstraint, constant: CGFloat) -> @MainActor () -> Void {
        let previous = constraint.constant
        constraint.constant = constant
        let metadata = Metadata.of(constraint)
        metadata.localPreviewCount += 1
        var used = false
        return { [weak constraint] in
            guard !used else { return }
            used = true
            metadata.localPreviewCount -= 1
            if constraint?.constant == constant { constraint?.constant = previous }
        }
    }
}

struct Box: Encodable {
    let x, y, width, height: CGFloat
    init(_ rect: CGRect) { (x, y, width, height) = (rect.origin.x, rect.origin.y, rect.width, rect.height) }
}
struct Guide: Encodable {
    let id, identifier: String
    let frame, screenFrame: Box
    @MainActor init(_ guide: UILayoutGuide, owner: UIView, screen: UICoordinateSpace) {
        id = Metadata.of(guide).id
        identifier = guide.identifier
        frame = Box(guide.layoutFrame)
        screenFrame = Box(owner.convert(guide.layoutFrame, to: screen))
    }
}
struct Edge: Encodable {
    let id: String
    let identifier, firstItem, secondItem, ownerId, registeredFor, axis: String?
    let firstAttribute, secondAttribute, relation, runtimeClass: String
    let multiplier, constant: CGFloat
    let priority: Float
    let isActive: Bool
    @MainActor init(_ constraint: NSLayoutConstraint, owner: UIView?, registration: UIView?) {
        id = Metadata.of(constraint).id
        ownerId = owner.map { Metadata.of($0).id }
        registeredFor = registration.map { Metadata.of($0).id }
        runtimeClass = NSStringFromClass(type(of: constraint))
        func direction(_ attribute: NSLayoutConstraint.Attribute) -> String? {
            switch attribute {
            case .left, .right, .leading, .trailing, .width, .centerX, .leftMargin, .rightMargin,
                 .leadingMargin, .trailingMargin, .centerXWithinMargins: return "horizontal"
            case .top, .bottom, .height, .centerY, .firstBaseline, .lastBaseline, .topMargin, .bottomMargin,
                 .centerYWithinMargins: return "vertical"
            default: return nil
            }
        }
        let first = direction(constraint.firstAttribute)
        let second = direction(constraint.secondAttribute)
        if let first, let second, first != second { axis = "mixed" } else { axis = first ?? second }
        identifier = constraint.identifier
        firstItem = constraint.firstItem.map { Metadata.of($0).id }
        secondItem = constraint.secondItem.map { Metadata.of($0).id }
        func attribute(_ value: NSLayoutConstraint.Attribute) -> String {
            let names = ["notAnAttribute", "left", "right", "top", "bottom", "leading", "trailing", "width",
                         "height", "centerX", "centerY", "lastBaseline", "firstBaseline", "leftMargin",
                         "rightMargin", "topMargin", "bottomMargin", "leadingMargin", "trailingMargin",
                         "centerXWithinMargins", "centerYWithinMargins"]
            return names.indices.contains(value.rawValue) ? names[value.rawValue] : String(value.rawValue)
        }
        firstAttribute = attribute(constraint.firstAttribute)
        secondAttribute = attribute(constraint.secondAttribute)
        relation = constraint.relation == .equal ? "equal" : constraint.relation == .lessThanOrEqual ? "lessThanOrEqual" : "greaterThanOrEqual"
        multiplier = constraint.multiplier
        constant = constraint.constant
        priority = constraint.priority.rawValue
        isActive = constraint.isActive
    }
}
struct Geometry: Encodable { let bounds: Box; let center: [String: CGFloat] }
struct Appearance: Encodable {
    let alpha: CGFloat
    let isHidden: Bool
    let backgroundColor: [String: CGFloat]?
    @MainActor init(_ view: UIView) {
        alpha = view.alpha
        isHidden = view.isHidden
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        if view.backgroundColor?.resolvedColor(with: view.traitCollection).getRed(&r, green: &g, blue: &b, alpha: &a) == true {
            backgroundColor = ["red": r, "green": g, "blue": b, "alpha": a]
        } else { backgroundColor = nil }
    }
}
#endif

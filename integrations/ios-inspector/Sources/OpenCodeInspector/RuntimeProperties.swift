#if DEBUG && targetEnvironment(simulator) && os(iOS)
import UIKit

private enum PropertyValue: Encodable {
    case text(String), number(CGFloat), flag(Bool)
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .text(let text): try value.encode(text)
        case .number(let number): try value.encode(number)
        case .flag(let flag): try value.encode(flag)
        }
    }
}

/// Scalar values retain their types through the wire format and deterministic verification.
struct ViewProperties: Encodable {
    private var values: [String: PropertyValue] = [:]
    func encode(to encoder: Encoder) throws { try values.encode(to: encoder) }

    @MainActor init(_ view: UIView, appliedValues: [String: CGFloat]) {
        values["layoutDirection"] = .text(view.effectiveUserInterfaceLayoutDirection == .rightToLeft ? "rtl" : "ltr")
        for (name, value) in appliedValues where value.isFinite { values["modifier:" + name] = .number(value) }
        if let control = view as? UIControl {
            values["isEnabled"] = .flag(control.isEnabled)
            values["isSelected"] = .flag(control.isSelected)
            values["isHighlighted"] = .flag(control.isHighlighted)
        }
        if let title = (view as? UIButton)?.currentTitle { text("title", title) }
        // Anonymous internal containers still supply geometry and constraints in the hierarchy.
        guard OpenCodeInspector.captureIdentifier(view)?.isEmpty == false || !Metadata.of(view).sites.isEmpty else { return }

        let layer = view.layer
        text("bundle", Bundle(for: type(of: view)).bundleIdentifier)
        if let module = NSStringFromClass(type(of: view)).split(separator: ".").dropLast().last { text("module", String(module)) }
        var responder = view.next
        for _ in 0..<64 {
            guard let current = responder else { break }
            if let controller = current as? UIViewController { text("viewController", NSStringFromClass(type(of: controller))); break }
            responder = current.next
        }
        values["interactionEnabled"] = .flag(view.isUserInteractionEnabled)
        values["isFocused"] = .flag(view.isFocused)
        values["isFirstResponder"] = .flag(view.isFirstResponder)
        values["isAccessibilityElement"] = .flag(view.isAccessibilityElement)
        text("accessibility.label", view.accessibilityLabel)
        text("accessibility.hint", view.accessibilityHint)
        if (view as? UITextField)?.isSecureTextEntry != true && (view as? UITextView)?.isSecureTextEntry != true {
            text("accessibility.value", view.accessibilityValue)
        }
        text("accessibility.traits", String(view.accessibilityTraits.rawValue))
        text("gestures", view.gestureRecognizers?.prefix(16).map { NSStringFromClass(type(of: $0)) }.joined(separator: ", "))
        text("animations", layer.animationKeys()?.prefix(16).joined(separator: ", "))
        if let window = view.window { number("screen.scale", window.screen.scale) }
        values["hasAmbiguousLayout"] = .flag(view.hasAmbiguousLayout)
        values["translatesAutoresizingMaskIntoConstraints"] = .flag(view.translatesAutoresizingMaskIntoConstraints)
        number("hugging.horizontal", CGFloat(view.contentHuggingPriority(for: .horizontal).rawValue))
        number("hugging.vertical", CGFloat(view.contentHuggingPriority(for: .vertical).rawValue))
        number("compressionResistance.horizontal", CGFloat(view.contentCompressionResistancePriority(for: .horizontal).rawValue))
        number("compressionResistance.vertical", CGFloat(view.contentCompressionResistancePriority(for: .vertical).rawValue))
        let intrinsic = view.intrinsicContentSize
        if intrinsic.width != UIView.noIntrinsicMetric { number("intrinsic.width", intrinsic.width) }
        if intrinsic.height != UIView.noIntrinsicMetric { number("intrinsic.height", intrinsic.height) }
        insets("safeArea", view.safeAreaInsets)
        insets("layoutMargins", view.layoutMargins)
        insets("alignmentInsets", view.alignmentRectInsets)
        values["clipsToBounds"] = .flag(view.clipsToBounds)
        number("cornerRadius", layer.cornerRadius)
        number("borderWidth", layer.borderWidth)
        number("shadow.radius", layer.shadowRadius)
        number("shadow.opacity", CGFloat(layer.shadowOpacity))
        number("shadow.offset.x", layer.shadowOffset.width)
        number("shadow.offset.y", layer.shadowOffset.height)
        number("layer.zPosition", layer.zPosition)
        number("contentMode", CGFloat(view.contentMode.rawValue))
        number("transform.a", view.transform.a)
        number("transform.b", view.transform.b)
        number("transform.c", view.transform.c)
        number("transform.d", view.transform.d)
        number("transform.tx", view.transform.tx)
        number("transform.ty", view.transform.ty)
        let traits = view.traitCollection
        color("backgroundColor", view.backgroundColor, traits)
        color("tintColor", view.tintColor, traits)
        color("borderColor", layer.borderColor.map { UIColor(cgColor: $0) }, traits)
        color("shadow.color", layer.shadowColor.map { UIColor(cgColor: $0) }, traits)
        for (style, name) in [(UIUserInterfaceStyle.light, "light"), (.dark, "dark")] {
            let resolved = UITraitCollection(traitsFrom: [traits, UITraitCollection(userInterfaceStyle: style)])
            color("backgroundColor." + name, view.backgroundColor, resolved)
        }
        let label = (view as? UILabel) ?? (view as? UIButton)?.titleLabel
        if let label {
            font(label.font)
            color("textColor", label.textColor, traits)
            number("textAlignment", CGFloat(label.textAlignment.rawValue))
            number("numberOfLines", CGFloat(label.numberOfLines))
            if let attributed = label.attributedText, attributed.length > 0 {
                var run = NSRange()
                let attributes = attributed.attributes(at: 0, effectiveRange: &run)
                // Only report uniform attributes for the whole label.
                if run.length == attributed.length {
                    if let kern = attributes[.kern] as? NSNumber { number("letterSpacing", CGFloat(truncating: kern)) }
                    if let paragraph = attributes[.paragraphStyle] as? NSParagraphStyle { number("lineSpacing", paragraph.lineSpacing) }
                }
            }
        } else if let field = view as? UITextField {
            font(field.font)
            color("textColor", field.textColor, traits)
        } else if let textView = view as? UITextView {
            font(textView.font)
            color("textColor", textView.textColor, traits)
        }
        if let scroll = view as? UIScrollView {
            insets("contentInset", scroll.contentInset)
            insets("adjustedContentInset", scroll.adjustedContentInset)
            number("contentOffset.x", scroll.contentOffset.x)
            number("contentOffset.y", scroll.contentOffset.y)
            number("contentSize.width", scroll.contentSize.width)
            number("contentSize.height", scroll.contentSize.height)
            values["isScrollEnabled"] = .flag(scroll.isScrollEnabled)
            values["isDragging"] = .flag(scroll.isDragging)
            values["isDecelerating"] = .flag(scroll.isDecelerating)
        }
        if let stack = view as? UIStackView {
            text("stack.axis", stack.axis == .horizontal ? "horizontal" : "vertical")
            number("stack.distribution", CGFloat(stack.distribution.rawValue))
            number("stack.alignment", CGFloat(stack.alignment.rawValue))
            number("stack.spacing", stack.spacing)
            number("stack.arrangedSubviews", CGFloat(stack.arrangedSubviews.count))
            values["stack.layoutMarginsRelative"] = .flag(stack.isLayoutMarginsRelativeArrangement)
        }
        if let stack = view.superview as? UIStackView, stack.arrangedSubviews.contains(view) {
            let spacing = stack.customSpacing(after: view)
            if spacing == UIStackView.spacingUseDefault { text("stack.spacingAfter", "default") }
            else if spacing == UIStackView.spacingUseSystem { text("stack.spacingAfter", "system") }
            else { number("stack.spacingAfter", spacing) }
        }
        if let image = (view as? UIImageView)?.image ?? (view as? UIButton)?.currentImage {
            number("image.width", image.size.width)
            number("image.height", image.size.height)
            number("image.scale", image.scale)
            values["image.isSymbol"] = .flag(image.isSymbolImage)
        }
        if let cell = view as? UITableViewCell { text("reuseIdentifier", cell.reuseIdentifier) }
        if let cell = view as? UICollectionReusableView { text("reuseIdentifier", cell.reuseIdentifier) }
    }

    private mutating func text(_ name: String, _ value: String?) {
        if let value { values[name] = .text(String(value.prefix(1024))) }
    }
    private mutating func number(_ name: String, _ value: CGFloat) {
        if value.isFinite { values[name] = .number(value) }
    }
    private mutating func insets(_ name: String, _ value: UIEdgeInsets) {
        number(name + ".top", value.top)
        number(name + ".left", value.left)
        number(name + ".bottom", value.bottom)
        number(name + ".right", value.right)
    }
    @MainActor private mutating func font(_ value: UIFont?) {
        guard let value else { return }
        text("font.family", value.familyName)
        text("font.name", value.fontName)
        number("font.pointSize", value.pointSize)
        if let traits = value.fontDescriptor.object(forKey: .traits) as? [UIFontDescriptor.TraitKey: Any],
           let weight = traits[.weight] as? NSNumber { number("font.weight", CGFloat(truncating: weight)) }
    }
    private mutating func color(_ name: String, _ value: UIColor?, _ traits: UITraitCollection) {
        guard let value else { return }
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard value.resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a),
              [r, g, b, a].allSatisfy({ $0.isFinite }) else { return }
        let components = [r, g, b, a].map { Int((min(1, max(0, $0)) * 255).rounded()) }
        text(name, String(format: "#%02X%02X%02X%02X", components[0], components[1], components[2], components[3]))
    }
}
#endif

import UIKit

/// App-Store-safe 40-pt UIKit accessory bar anchored to `view.keyboardLayoutGuide.topAnchor`
/// (zero Private-API swizzling). Automatically hides when a hardware keyboard is attached
/// (`keyboardHeight < 80`) or when a visual module (`blocks`, `automata`) is active.
@MainActor
public final class CodeAccessoryBar: UIView {
    public static let barHeight: CGFloat = 40
    public static let hardwareKeyboardHeightThreshold: CGFloat = 80

    /// Callback invoked whenever a student taps a symbol key.
    public var onInsertText: ((String) -> Void)?
    /// Callback invoked whenever a student taps an editor action key
    /// (`indent`, `outdent`, `undo`, `redo`, `dismissKeyboard`).
    public var onCommand: ((String) -> Void)?

    private let scrollView = UIScrollView()
    private let stackView = UIStackView()
    private var currentContext = NativeEditorContext(
        moduleKind: .java,
        readOnly: true,
        inExam: false
    )
    private var currentKeyboardHeight: CGFloat = 0

    public override init(frame: CGRect) {
        super.init(frame: frame)
        configureView()
        rebuildKeys(for: currentContext)
        updateVisibility()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    /// Returns the deterministic key row for a given workbench module and active file path,
    /// or `nil` when the bar should stay hidden (`blocks`, `automata`).
    public static func keys(for moduleKind: ModuleKind, filePath: String? = nil) -> [String]? {
        if moduleKind == .web, let normalized = filePath?.lowercased() {
            if normalized.hasSuffix(".css") {
                return ["{", "}", ":", ";", "(", ")", "#", ".", "-", "\""]
            }
            if normalized.hasSuffix(".js") || normalized.hasSuffix(".mjs") {
                return ["{", "}", "(", ")", "[", "]", ";", "=", "=>", "\"", "'"]
            }
        }
        return keys(for: moduleKind)
    }

    /// Returns the deterministic key row for a given workbench module, or `nil` when
    /// the bar should stay hidden (`blocks`, `automata`).
    public static func keys(for moduleKind: ModuleKind) -> [String]? {
        switch moduleKind {
        case .java:
            return ["{", "}", "(", ")", "[", "]", ";", "=", "!", "&", "|", "<", ">", "\""]
        case .sql:
            return ["SELECT", "*", "=", "'", "(", ")", ";", ",", "_"]
        case .python:
            return [":", "(", ")", "[", "]", "\"", "'", "=", "#", "_"]
        case .web:
            return ["<", ">", "/", "=", "\"", "{", "}", ";", ":"]
        case .struktogramm:
            return ["=", "!=", "<", ">", "(", ")", "\""]
        case .blocks, .automata:
            return nil
        }
    }

    /// Normalizes German/typographic smart quotes and dashes to ASCII programming symbols
    /// before forwarding text to the CodeMirror 6 editor.
    public static func normalizeSmartQuotes(_ input: String) -> String {
        input
            .replacingOccurrences(of: "\u{201E}", with: "\"") // „
            .replacingOccurrences(of: "\u{201C}", with: "\"") // “
            .replacingOccurrences(of: "\u{201D}", with: "\"") // ”
            .replacingOccurrences(of: "\u{00AB}", with: "\"") // «
            .replacingOccurrences(of: "\u{00BB}", with: "\"") // »
            .replacingOccurrences(of: "\u{201A}", with: "'")  // ‚
            .replacingOccurrences(of: "\u{2018}", with: "'")  // ‘
            .replacingOccurrences(of: "\u{2019}", with: "'")  // ’
            .replacingOccurrences(of: "\u{2013}", with: "-")  // –
            .replacingOccurrences(of: "\u{2014}", with: "-")  // —
    }

    /// Updates the active editor context reported via `window.oideNative.setEditorContext`.
    public func updateEditorContext(_ context: NativeEditorContext) {
        let keysChanged = context.moduleKind != currentContext.moduleKind
            || context.filePath != currentContext.filePath
        currentContext = context
        if keysChanged {
            rebuildKeys(for: context)
        }
        updateVisibility()
    }

    /// Updates the observed on-screen keyboard height so the bar auto-hides when a
    /// hardware keyboard is attached (`height < 80 pt`).
    public func updateKeyboardHeight(_ height: CGFloat) {
        currentKeyboardHeight = height
        updateVisibility()
    }

    public var hasHardwareKeyboardAttached: Bool {
        currentKeyboardHeight < Self.hardwareKeyboardHeightThreshold
    }

    private func configureView() {
        translatesAutoresizingMaskIntoConstraints = false
        backgroundColor = .secondarySystemBackground

        let topHairline = UIView()
        topHairline.translatesAutoresizingMaskIntoConstraints = false
        topHairline.backgroundColor = .separator
        addSubview(topHairline)

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.alwaysBounceHorizontal = true
        addSubview(scrollView)

        stackView.translatesAutoresizingMaskIntoConstraints = false
        stackView.axis = .horizontal
        stackView.spacing = 6
        stackView.alignment = .center
        stackView.distribution = .fill
        scrollView.addSubview(stackView)

        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: Self.barHeight),
            topHairline.topAnchor.constraint(equalTo: topAnchor),
            topHairline.leadingAnchor.constraint(equalTo: leadingAnchor),
            topHairline.trailingAnchor.constraint(equalTo: trailingAnchor),
            topHairline.heightAnchor.constraint(equalToConstant: 1.0 / UIScreen.main.scale),

            scrollView.topAnchor.constraint(equalTo: topAnchor),
            scrollView.bottomAnchor.constraint(equalTo: bottomAnchor),
            scrollView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            scrollView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),

            stackView.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
            stackView.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
            stackView.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
            stackView.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
            stackView.heightAnchor.constraint(equalTo: scrollView.frameLayoutGuide.heightAnchor),
        ])
    }

    private func rebuildKeys(for context: NativeEditorContext) {
        for subview in stackView.arrangedSubviews {
            stackView.removeArrangedSubview(subview)
            subview.removeFromSuperview()
        }

        guard let symbols = Self.keys(for: context.moduleKind, filePath: context.filePath) else {
            return
        }

        let leadingActions: [(title: String, command: String, accessibilityLabel: String)] = [
            ("⇥", "indent", "Einrücken"),
            ("⇤", "outdent", "Ausrücken"),
            ("↶", "undo", "Rückgängig"),
            ("↷", "redo", "Wiederholen"),
        ]
        for action in leadingActions {
            stackView.addArrangedSubview(
                makeActionButton(
                    title: action.title,
                    command: action.command,
                    accessibilityLabel: action.accessibilityLabel
                )
            )
        }

        for symbol in symbols {
            let button = makeKeyButton(for: symbol)
            stackView.addArrangedSubview(button)
        }

        stackView.addArrangedSubview(
            makeActionButton(
                title: "⌨︎↓",
                command: "dismissKeyboard",
                accessibilityLabel: "Tastatur ausblenden"
            )
        )
    }

    private func makeActionButton(
        title: String,
        command: String,
        accessibilityLabel: String
    ) -> UIButton {
        var config = UIButton.Configuration.filled()
        config.title = title
        config.baseBackgroundColor = .systemFill
        config.baseForegroundColor = .label
        config.cornerStyle = .medium
        config.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 9, bottom: 4, trailing: 9)
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = UIFont.systemFont(ofSize: 14, weight: .semibold)
            return outgoing
        }

        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.onCommand?(command)
        })
        button.accessibilityLabel = accessibilityLabel
        return button
    }

    private func makeKeyButton(for symbol: String) -> UIButton {
        var config = UIButton.Configuration.filled()
        config.title = symbol
        config.baseBackgroundColor = .tertiarySystemBackground
        config.baseForegroundColor = .label
        config.cornerStyle = .medium
        config.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 10, bottom: 4, trailing: 10)
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = UIFont.monospacedSystemFont(ofSize: 15, weight: .medium)
            return outgoing
        }

        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            let normalized = Self.normalizeSmartQuotes(symbol)
            self.onInsertText?(normalized)
        })
        button.accessibilityLabel = "Zeichen \(symbol) einfügen"
        return button
    }

    private func updateVisibility() {
        let hasKeys = Self.keys(for: currentContext.moduleKind, filePath: currentContext.filePath) != nil
        let shouldShow = hasKeys
            && !currentContext.readOnly
            && currentKeyboardHeight >= Self.hardwareKeyboardHeightThreshold
        isHidden = !shouldShow
    }
}

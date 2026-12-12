import Foundation
import UIKit
import WebKit

/// Delegate notified when `window.oideNative` (v1) posts a verified message from
/// the trusted IDE main frame or when a hardware keyboard `UIKeyCommand` fires.
@MainActor
public protocol OideWebViewBridgeDelegate: AnyObject {
    func webView(_ webView: OideWebView, didReceiveBridgeMessage message: NativeBridgeWebToHostMessage)
    func webView(_ webView: OideWebView, didTriggerKeyCommand command: String)
}

/// UIKit `WKWebView` subclass implementing:
/// - Strict `.nonPersistent()` data store isolation when `sharedDevice == true`
/// - `window.oideNative` (v1) frozen JS bridge injected strictly ONLY on the verified IDE origin
/// - Fail-closed origin check before every `evaluateJavaScript` dispatch
/// - Deterministic `UIKeyCommand` responder chain (`⌘S`, `⌘Enter`, `⌘/`, `⌘1`, `⌘2`, `Tab`, etc.)
/// - Structured `URLComponents` `WKNavigationDelegate` allowlist (immune to prefix/userinfo/traversal bypasses)
@MainActor
public final class OideWebView: WKWebView {
    public static let scriptMessageHandlerName = "oideNativeV1"

    public weak var bridgeDelegate: OideWebViewBridgeDelegate?
    private let configStore: ManagedConfigStore
    private let enableNativeBridge: Bool
    private var navigationAllowlistPrefixes: [String] = []
    private var editorContext = NativeEditorContext(
        moduleKind: .java,
        readOnly: true,
        inExam: false
    )
    private var messageProxy: WeakScriptMessageProxy?

    public init(
        configStore: ManagedConfigStore,
        dataStore: WKWebsiteDataStore? = nil,
        enableNativeBridge: Bool = true
    ) {
        self.configStore = configStore
        self.enableNativeBridge = enableNativeBridge

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
            ?? (configStore.current.sharedDevice ? .nonPersistent() : .default())
        configuration.allowsInlineMediaPlayback = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true

        let userContentController = WKUserContentController()
        if enableNativeBridge {
            let script = WKUserScript(
                source: Self.makeBridgeBootstrapScript(
                    trustedOrigin: Self.normalizedOriginString(from: configStore.current.serverBaseUrl)
                ),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            userContentController.addUserScript(script)
        }
        configuration.userContentController = userContentController

        super.init(frame: .zero, configuration: configuration)

        if enableNativeBridge {
            let proxy = WeakScriptMessageProxy(target: self)
            self.messageProxy = proxy
            configuration.userContentController.add(proxy, name: Self.scriptMessageHandlerName)
        }

        navigationDelegate = self
        allowsBackForwardNavigationGestures = false
        scrollView.contentInsetAdjustmentBehavior = .never
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    /// Explicitly unregisters the `WKScriptMessageHandler` on the main actor before
    /// tearing down this WebView (avoids accessing `@MainActor` state in `nonisolated deinit`).
    public func tearDownBridge() {
        if enableNativeBridge {
            configuration.userContentController.removeScriptMessageHandler(
                forName: Self.scriptMessageHandlerName
            )
        }
        messageProxy = nil
    }

    /// Sets an explicit exam URL allowlist (overrides general managed host suffixes while active).
    public func setExamNavigationAllowlist(_ prefixes: [String]) {
        navigationAllowlistPrefixes = prefixes
    }

    /// Updates the active web editor context so `keyCommands` only claims effective shortcuts
    /// (respecting read-only, exam mode, and test-grading availability).
    public func updateEditorContext(_ context: NativeEditorContext) {
        editorContext = context
    }

    /// Fail-closed check ensuring the WebView is currently displaying the verified IDE origin
    /// before any host-to-web `evaluateJavaScript` call executes.
    private var isCurrentlyOnTrustedIdeOrigin: Bool {
        guard enableNativeBridge,
              let currentUrl = self.url else {
            return false
        }
        return configStore.current.isTrustedIdeOrigin(currentUrl)
    }

    /// Pushes a typed `NativeBridgeHostToWebEvent` into `window.oideNative`.
    public func dispatchHostEvent(_ event: NativeBridgeHostToWebEvent) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let data = try? JSONEncoder().encode(event),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.__oideNativeDispatch && window.__oideNativeDispatch(\(json));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Resolves a pending Promise on `window.oideNative` for `requestId`.
    public func resolveBridgeRequest<T: Encodable>(requestId: String, payload: T) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let payloadData = try? JSONEncoder().encode(payload),
              let payloadJson = String(data: payloadData, encoding: .utf8),
              let reqIdJson = Self.encodeJsonStringLiteral(requestId) else {
            return
        }
        let js = "window.__oideNativeResolve && window.__oideNativeResolve(\(reqIdJson), \(payloadJson));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Resolves a void Promise on `window.oideNative` for `requestId`.
    public func resolveBridgeVoidRequest(requestId: String) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let reqIdJson = Self.encodeJsonStringLiteral(requestId) else {
            return
        }
        let js = "window.__oideNativeResolve && window.__oideNativeResolve(\(reqIdJson), undefined);"
        evaluateJavaScript(js, completionHandler: nil)
    }

    /// Rejects a pending Promise on `window.oideNative` for `requestId`.
    public func rejectBridgeRequest(requestId: String, message: String) {
        guard isCurrentlyOnTrustedIdeOrigin,
              let reqIdJson = Self.encodeJsonStringLiteral(requestId),
              let msgJson = Self.encodeJsonStringLiteral(message) else {
            return
        }
        let js = "window.__oideNativeReject && window.__oideNativeReject(\(reqIdJson), \(msgJson));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Deterministic UIKeyCommand Responder Chain

    public override var keyCommands: [UIKeyCommand]? {
        guard enableNativeBridge else { return super.keyCommands }

        var definitions: [(input: String, flags: UIKeyModifierFlags, title: String, command: String)] = [
            ("s", .command, "Speichern", "save"),
            ("\r", .command, "Ausführen", "run"),
            ("r", .command, "Ausführen", "run"),
            ("k", .command, "Befehlspalette", "commandPalette"),
            (".", .command, "Stopp", "stop"),
            ("f", .command, "Suchen", "find"),
            ("b", [.command, .shift], "Fehler melden", "reportBug"),
        ]

        if editorContext.canRunTests == true {
            definitions.append(("\r", [.command, .shift], "Prüfen", "runTests"))
        }

        let isEditableCodeEditor = !editorContext.readOnly && (
            editorContext.moduleKind == .java
                || editorContext.moduleKind == .python
                || editorContext.moduleKind == .sql
                || editorContext.moduleKind == .web
        )
        if isEditableCodeEditor {
            definitions.append(("/", .command, "Kommentar umschalten", "toggleComment"))
            definitions.append(("7", [.command, .shift], "Kommentar umschalten (QWERTZ)", "toggleComment"))
            definitions.append(("\t", [], "Einrücken", "indent"))
            definitions.append(("\t", .shift, "Ausrücken", "outdent"))
        }

        if editorContext.inExam {
            definitions.append(("1", .command, "Prüfung Teil A", "switchPartA"))
            definitions.append(("2", .command, "Prüfung Teil B", "switchPartB"))
        }

        return definitions.map { item in
            let cmd = UIKeyCommand(
                title: item.title,
                action: #selector(handleShortcutKeyCommand(_:)),
                input: item.input,
                modifierFlags: item.flags,
                propertyList: item.command
            )
            cmd.wantsPriorityOverSystemBehavior = true
            return cmd
        }
    }

    @objc private func handleShortcutKeyCommand(_ sender: UIKeyCommand) {
        guard let command = sender.propertyList as? String else { return }
        let event = NativeCommandEvent(
            command: command,
            timestamp: ISO8601DateFormatter().string(from: Date())
        )
        dispatchHostEvent(.command(event: event))
        bridgeDelegate?.webView(self, didTriggerKeyCommand: command)
    }

    // MARK: - Bridge Message Decoding & Strict Origin Guard

    fileprivate func handleScriptMessage(_ message: WKScriptMessage) {
        guard enableNativeBridge,
              message.name == Self.scriptMessageHandlerName,
              message.frameInfo.isMainFrame else {
            return
        }

        // Verify BOTH WKSecurityOrigin (protocol, host, normalized default port)
        // AND frameInfo.request.url strictly match the configured IDE origin.
        let secOrigin = message.frameInfo.securityOrigin
        let secPort: Int? = secOrigin.port == 0 ? nil : secOrigin.port
        guard configStore.current.isTrustedIdeOrigin(
            scheme: secOrigin.protocol,
            host: secOrigin.host,
            port: secPort
        ) else {
            return
        }

        guard let requestUrl = message.frameInfo.request.url,
              configStore.current.isTrustedIdeOrigin(requestUrl) else {
            return
        }

        let rawData: Data?
        if let str = message.body as? String {
            rawData = str.data(using: .utf8)
        } else if JSONSerialization.isValidJSONObject(message.body) {
            rawData = try? JSONSerialization.data(withJSONObject: message.body)
        } else {
            rawData = nil
        }

        guard let data = rawData,
              let decoded = try? JSONDecoder().decode(NativeBridgeWebToHostMessage.self, from: data) else {
            return
        }

        bridgeDelegate?.webView(self, didReceiveBridgeMessage: decoded)
    }

    /// Serializes any Swift string into a safe JSON string literal via `JSONEncoder`
    /// (zero manual quote/backslash escaping).
    private static func encodeJsonStringLiteral(_ value: String) -> String? {
        guard let data = try? JSONEncoder().encode(value) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Returns a normalized browser-compatible `window.location.origin` string
    /// (omitting default ports `:443` for `https` and `:80` for `http`).
    public static func normalizedOriginString(from url: URL) -> String {
        let scheme = (url.scheme ?? "https").lowercased()
        let host = (url.host ?? "").lowercased()
        let defaultPort = scheme == "https" ? 443 : 80
        if let port = url.port, port != defaultPort {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    /// Structured exam URL allowlist matcher immune to prefix spoofing (`host.evil.com`),
    /// userinfo spoofing (`user@evil.com`), and `..` path traversal.
    public static func isUrl(
        _ candidate: URL,
        matchingAllowedPrefix rawPrefix: String,
        allowInsecureLocalHttp: Bool
    ) -> Bool {
        guard let prefixUrl = URL(string: rawPrefix),
              let candidateComponents = URLComponents(url: candidate, resolvingAgainstBaseURL: true),
              let prefixComponents = URLComponents(url: prefixUrl, resolvingAgainstBaseURL: true),
              candidateComponents.user == nil,
              candidateComponents.password == nil,
              prefixComponents.user == nil,
              prefixComponents.password == nil,
              let candidateScheme = candidateComponents.scheme?.lowercased(),
              let prefixScheme = prefixComponents.scheme?.lowercased(),
              let candidateHost = candidateComponents.host?.lowercased(),
              let prefixHost = prefixComponents.host?.lowercased(),
              !candidateHost.isEmpty,
              !prefixHost.isEmpty else {
            return false
        }

        let validScheme = candidateScheme == "https"
            || (allowInsecureLocalHttp
                && candidateScheme == "http"
                && ManagedAppConfig.isAllowedLocalDevHost(candidateHost))
        guard validScheme, candidateScheme == prefixScheme else {
            return false
        }

        guard candidateHost == prefixHost else {
            return false
        }

        let defaultPort = candidateScheme == "https" ? 443 : 80
        let candidatePort = candidateComponents.port ?? defaultPort
        let prefixPort = prefixComponents.port ?? defaultPort
        guard candidatePort == prefixPort else {
            return false
        }

        let candidatePath = candidate.standardized.path.isEmpty ? "/" : candidate.standardized.path
        var allowedPath = prefixUrl.standardized.path.isEmpty ? "/" : prefixUrl.standardized.path
        if allowedPath.count > 1 && allowedPath.hasSuffix("/") {
            allowedPath.removeLast()
        }

        if allowedPath == "/" {
            return true
        }
        return candidatePath == allowedPath || candidatePath.hasPrefix(allowedPath + "/")
    }

    /// Generates the frozen `window.oideNative` (v1) bootstrap script matching
    /// `packages/contracts/src/native-bridge.ts` (`OideNativeBridgeV1`).
    private static func makeBridgeBootstrapScript(trustedOrigin: String) -> String {
        let originJson = encodeJsonStringLiteral(trustedOrigin) ?? "\"\""
        let handlerNameJson = encodeJsonStringLiteral(Self.scriptMessageHandlerName) ?? "\"oideNativeV1\""
        return """
        (function() {
          if (window.location.origin !== \(originJson)) { return; }
          if (window.oideNative) { return; }

          var handlerName = \(handlerNameJson);
          var pending = Object.create(null);
          var seq = 0;
          var commandListeners = [];
          var insertTextListeners = [];
          var saveAckListeners = [];
          var examEventListeners = [];
          var dirtyCollector = null;

          function post(payload) {
            window.webkit.messageHandlers[handlerName].postMessage(JSON.stringify(payload));
          }

          function invoke(type, extra) {
            return new Promise(function(resolve, reject) {
              var requestId = "req_" + (++seq);
              pending[requestId] = { resolve: resolve, reject: reject };
              var body = Object.assign({ type: type, requestId: requestId }, extra || {});
              post(body);
            });
          }

          window.__oideNativeResolve = function(requestId, value) {
            var entry = pending[requestId];
            if (!entry) { return; }
            delete pending[requestId];
            entry.resolve(value);
          };

          window.__oideNativeReject = function(requestId, message) {
            var entry = pending[requestId];
            if (!entry) { return; }
            delete pending[requestId];
            entry.reject(new Error(String(message || "Native bridge error")));
          };

          window.__oideNativeDispatch = function(msg) {
            if (!msg || typeof msg !== "object") { return; }
            switch (msg.type) {
              case "command":
                commandListeners.forEach(function(fn) { fn(msg.event); });
                break;
              case "insertText":
                insertTextListeners.forEach(function(fn) { fn(msg.text); });
                break;
              case "nativeSaveAck":
                saveAckListeners.forEach(function(fn) { fn(msg.ack); });
                break;
              case "examEvent":
                examEventListeners.forEach(function(fn) { fn(msg.event); });
                break;
              case "requestDirtySnapshots":
                var snapshots = typeof dirtyCollector === "function" ? (dirtyCollector() || []) : [];
                post({ type: "dirtySnapshotResponse", requestId: msg.requestId, snapshots: snapshots });
                break;
            }
          };

          function subscribe(list, fn) {
            list.push(fn);
            return function() {
              var idx = list.indexOf(fn);
              if (idx >= 0) { list.splice(idx, 1); }
            };
          }

          var bridge = Object.freeze({
            protocolVersion: \(OideNativeBridgeVersion.current),
            getEnvironment: function() { return invoke("getEnvironment"); },
            getDiagnostics: function() { return invoke("getDiagnostics"); },
            loginKeycloak: function() { return invoke("loginKeycloak"); },
            scanQrLogin: function() { return invoke("scanQrLogin"); },
            wipeSharedDevice: function() { return invoke("wipeSharedDevice"); },
            setAuthToken: function(token) { post(token ? { type: "setAuthToken", token: String(token) } : { type: "setAuthToken" }); },
            setEditorContext: function(context) { post({ type: "setEditorContext", context: context }); },
            onCommand: function(handler) { return subscribe(commandListeners, handler); },
            onInsertText: function(handler) { return subscribe(insertTextListeners, handler); },
            registerDirtyCollector: function(collector) { dirtyCollector = collector; },
            onNativeSaveAck: function(handler) { return subscribe(saveAckListeners, handler); },
            flushPendingOfflineSaves: function() { return invoke("flushPendingOfflineSaves"); },
            startExamFromTicket: function(ticket) { return invoke("startExamFromTicket", { ticket: ticket }); },
            switchExamPart: function(part) { return invoke("switchExamPart", { part: part }); },
            submitExamAndUnlock: function() { return invoke("submitExamAndUnlock"); },
            claimHotSwapViaQr: function() { return invoke("claimHotSwapViaQr"); },
            onExamEvent: function(handler) { return subscribe(examEventListeners, handler); }
          });

          Object.defineProperty(window, "oideNative", {
            value: bridge,
            writable: false,
            configurable: false,
            enumerable: true
          });
        })();
        """
    }
}

extension OideWebView: WKNavigationDelegate {
    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        // Allow internal about:blank initialization.
        if url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }

        // During an active exam, enforce the structured URL allowlist.
        if !navigationAllowlistPrefixes.isEmpty {
            let allowInsecure = configStore.current.allowInsecureLocalHttp
            let permitted = navigationAllowlistPrefixes.contains { prefix in
                Self.isUrl(url, matchingAllowedPrefix: prefix, allowInsecureLocalHttp: allowInsecure)
            }
            decisionHandler(permitted ? .allow : .cancel)
            return
        }

        decisionHandler(configStore.current.isAllowedNavigationUrl(url) ? .allow : .cancel)
    }
}

/// Prevents `WKUserContentController` retain cycles while matching Swift 6 `@MainActor`
/// isolation of `WKScriptMessageHandler`.
@MainActor
private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var target: OideWebView?

    init(target: OideWebView) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.handleScriptMessage(message)
    }
}

import AVFoundation
import SwiftUI
import UIKit

/// SwiftUI `AVFoundation` QR scanner modal wrapped in `UIHostingController` by UIKit hosts.
/// Used for Grade-6 class QR login cards, exam hot-swap QR claims, and Tier-2 emergency unlock QR codes.
/// One-time device camera permission survives Shared iPad wipes (no repeated WebKit prompts).
public struct QrScannerView: View {
    public let prompt: String
    public let onCodeScanned: (String) -> Void
    public let onCancel: () -> Void

    @State private var cameraPermissionDenied = false

    public init(
        prompt: String = "QR-Code in den Rahmen halten",
        onCodeScanned: @escaping (String) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.prompt = prompt
        self.onCodeScanned = onCodeScanned
        self.onCancel = onCancel
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                if cameraPermissionDenied {
                    VStack(spacing: 16) {
                        Image(systemName: "camera.fill")
                            .font(.system(size: 44))
                            .foregroundStyle(.secondary)
                        Text("Kamerazugriff erforderlich")
                            .font(.headline)
                        Text("Bitte erlaube den Kamerazugriff in den iPad-Einstellungen, um QR-Karten zu scannen.")
                            .multilineTextAlignment(.center)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 24)
                    }
                } else {
                    QrCapturePreview(
                        onCodeScanned: onCodeScanned,
                        onPermissionDenied: { cameraPermissionDenied = true }
                    )
                    .ignoresSafeArea()

                    VStack {
                        Spacer()
                        Text(prompt)
                            .font(.callout.weight(.medium))
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.bottom, 32)
                    }
                }
            }
            .navigationTitle("QR-Code scannen")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Abbrechen", action: onCancel)
                }
            }
        }
    }
}

private struct QrCapturePreview: UIViewControllerRepresentable {
    let onCodeScanned: (String) -> Void
    let onPermissionDenied: () -> Void

    func makeUIViewController(context: Context) -> QrCaptureViewController {
        let controller = QrCaptureViewController()
        controller.onCodeScanned = onCodeScanned
        controller.onPermissionDenied = onPermissionDenied
        return controller
    }

    func updateUIViewController(_ uiViewController: QrCaptureViewController, context: Context) {}
}

@MainActor
private final class QrCaptureViewController: UIViewController {
    var onCodeScanned: ((String) -> Void)?
    var onPermissionDenied: (() -> Void)?

    private let sessionController = CaptureSessionController()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var hasDeliveredResult = false
    private let metadataDelegate = QrMetadataDelegate()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        metadataDelegate.onPayload = { [weak self] payload in
            Task { @MainActor in
                guard let self, !self.hasDeliveredResult else { return }
                self.hasDeliveredResult = true
                self.sessionController.stopRunning()
                self.onCodeScanned?(payload)
            }
        }
        checkCameraAuthorizationAndStart()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionController.stopRunning()
    }

    private func checkCameraAuthorizationAndStart() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureAndStartSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                Task { @MainActor in
                    if granted {
                        self?.configureAndStartSession()
                    } else {
                        self?.onPermissionDenied?()
                    }
                }
            }
        case .denied, .restricted:
            onPermissionDenied?()
        @unknown default:
            onPermissionDenied?()
        }
    }

    private func configureAndStartSession() {
        guard let layer = sessionController.configureAndMakePreviewLayer(delegate: metadataDelegate) else {
            onPermissionDenied?()
            return
        }
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer
        sessionController.startRunning()
    }
}

/// Serializes all `AVCaptureSession` start/stop calls on a dedicated queue so
/// `@MainActor` callers never capture non-`Sendable` `AVCaptureSession` across queues.
private final class CaptureSessionController: @unchecked Sendable {
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "de.oide.ipad.qr-capture")

    @MainActor
    func configureAndMakePreviewLayer(
        delegate: AVCaptureMetadataOutputObjectsDelegate
    ) -> AVCaptureVideoPreviewLayer? {
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            return nil
        }

        session.beginConfiguration()
        session.addInput(input)

        let metadataOutput = AVCaptureMetadataOutput()
        if session.canAddOutput(metadataOutput) {
            session.addOutput(metadataOutput)
            metadataOutput.setMetadataObjectsDelegate(delegate, queue: .main)
            metadataOutput.metadataObjectTypes = [.qr]
        }
        session.commitConfiguration()

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        return layer
    }

    func startRunning() {
        queue.async { [self] in
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func stopRunning() {
        queue.async { [self] in
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }
}

private final class QrMetadataDelegate: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    var onPayload: (@Sendable (String) -> Void)?

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              readable.type == .qr,
              let value = readable.stringValue,
              !value.isEmpty else {
            return
        }
        onPayload?(value)
    }
}

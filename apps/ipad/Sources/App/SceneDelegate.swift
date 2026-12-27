import UIKit

@MainActor
public final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    public var window: UIWindow?
    private var rootViewController: RootViewController?

    public func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let rootVC = RootViewController()
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = rootVC
        rootVC.shieldWindow = window
        window.makeKeyAndVisible()
        self.rootViewController = rootVC
        self.window = window
    }

    public func sceneWillResignActive(_ scene: UIScene) {
        rootViewController?.setPrivacyShieldVisible(true)
    }

    public func sceneDidEnterBackground(_ scene: UIScene) {
        rootViewController?.handleSceneDidEnterBackground()
    }

    public func sceneWillEnterForeground(_ scene: UIScene) {
        rootViewController?.handleSceneWillEnterForeground()
    }

    public func sceneDidBecomeActive(_ scene: UIScene) {
        rootViewController?.setPrivacyShieldVisible(false)
        rootViewController?.handleSceneDidBecomeActive()
    }
}

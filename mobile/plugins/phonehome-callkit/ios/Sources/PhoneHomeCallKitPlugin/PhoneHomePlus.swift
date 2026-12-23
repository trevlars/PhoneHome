import Foundation
import StoreKit

/// PhoneHome's one-time unlocks (docs/pricing.md). Everything the web app does stays free.
/// The unlock adds what only the native app can do, starting with ringing when the app is
/// closed (PushKit → CallKit).
///
/// Products, all non-consumable, round prices only:
/// - personal: $5.00, this Apple ID's devices, Family Sharing off
/// - family:   $10.00, Family Sharing on
/// - upgrade:  $5.00, personal → family, Family Sharing on, offered only to personal owners
/// - trial30:  $0, Apple's "30-day Trial" item (App Store Review Guideline 3.1.1)
///
/// Anyone who first installed the App Store app at or before `lastFreeBuild` keeps ringing
/// without paying (StoreKit's AppTransaction, iOS 16+, production only).
@objc public final class PhoneHomePlus: NSObject {
    @objc public static let shared = PhoneHomePlus()

    public static let personalId = "app.phonehome.ios.plus.personal"
    public static let familyId = "app.phonehome.ios.plus.family"
    public static let upgradeId = "app.phonehome.ios.plus.upgrade"
    public static let trialId = "app.phonehome.ios.plus.trial30"
    static let allIds = [personalId, familyId, upgradeId, trialId]
    static let trialSeconds: TimeInterval = 30 * 24 * 3600
    /// Build 20 is 1.0.2, the last App Store build before the unlock existed.
    static let lastFreeBuild = 20
    private static let cacheKey = "ph_plus_rings_when_closed"

    public struct Status: Equatable {
        /// none | personal | family
        public var tier = "none"
        public var trialActive = false
        public var trialEndsAt: Date?
        public var trialUsed = false
        public var grandfathered = false

        public var ringsWhenClosed: Bool { tier != "none" || trialActive || grandfathered }

        public func dictionary() -> [String: Any] {
            var d: [String: Any] = [
                "tier": tier,
                "trialActive": trialActive,
                "trialUsed": trialUsed,
                "grandfathered": grandfathered,
                "ringsWhenClosed": ringsWhenClosed,
            ]
            if let ends = trialEndsAt { d["trialEndsAt"] = ends.timeIntervalSince1970 * 1000 }
            return d
        }
    }

    public enum PlusError: LocalizedError {
        case unknownProduct
        case upgradeNeedsPersonal
        case productUnavailable
        case unverified

        public var errorDescription: String? {
            switch self {
            case .unknownProduct: return "Unknown PhoneHome purchase."
            case .upgradeNeedsPersonal: return "The family upgrade is for people who already own PhoneHome for themselves."
            case .productUnavailable: return "The App Store did not return this purchase. Try again later."
            case .unverified: return "The App Store could not verify this purchase."
            }
        }
    }

    public private(set) var status = Status()
    /// Called on the main thread whenever the status changes.
    public var onChange: ((Status) -> Void)?
    private var updatesTask: Task<Void, Never>?

    /// The last decision, readable before StoreKit answers. A first run after updating from
    /// an app that predates the unlock assumes yes, so a call that wakes it still rings.
    public func cachedRingsWhenClosed(existingInstall: Bool) -> Bool {
        let defaults = UserDefaults.standard
        if defaults.object(forKey: Self.cacheKey) == nil {
            defaults.set(existingInstall, forKey: Self.cacheKey)
        }
        return defaults.bool(forKey: Self.cacheKey)
    }

    /// Listen for purchases, refunds, Family Sharing changes, then check once.
    public func start() {
        guard updatesTask == nil else { return }
        updatesTask = Task.detached { [weak self] in
            for await result in Transaction.updates {
                if case .verified(let transaction) = result {
                    await transaction.finish()
                }
                await self?.refresh()
            }
        }
        Task { await refresh() }
    }

    @discardableResult
    public func refresh() async -> Status {
        var next = Status()
        for await result in Transaction.currentEntitlements {
            guard case .verified(let transaction) = result, transaction.revocationDate == nil else {
                continue
            }
            switch transaction.productID {
            case Self.familyId, Self.upgradeId:
                next.tier = "family"
            case Self.personalId:
                if next.tier == "none" { next.tier = "personal" }
            case Self.trialId:
                let ends = transaction.purchaseDate.addingTimeInterval(Self.trialSeconds)
                next.trialUsed = true
                next.trialEndsAt = ends
                next.trialActive = ends > Date()
            default:
                break
            }
        }
        next.grandfathered = await Self.firstInstalledBeforeUnlock()
        await MainActor.run { self.apply(next) }
        return next
    }

    /// kind: personal | family | upgrade | trial
    public func purchase(_ kind: String) async throws -> Status {
        let id: String
        switch kind {
        case "personal": id = Self.personalId
        case "family": id = Self.familyId
        case "upgrade": id = Self.upgradeId
        case "trial": id = Self.trialId
        default: throw PlusError.unknownProduct
        }
        if kind == "upgrade" {
            let current = await refresh()
            if current.tier != "personal" { throw PlusError.upgradeNeedsPersonal }
        }
        guard let product = try await Product.products(for: [id]).first else {
            throw PlusError.productUnavailable
        }
        switch try await product.purchase() {
        case .success(let verification):
            guard case .verified(let transaction) = verification else { throw PlusError.unverified }
            await transaction.finish()
        case .userCancelled, .pending:
            break
        @unknown default:
            break
        }
        return await refresh()
    }

    /// Apple requires a Restore Purchases control for non-consumables.
    public func restore() async throws -> Status {
        try await AppStore.sync()
        return await refresh()
    }

    /// Localized prices for the purchase screen.
    public func products() async -> [[String: String]] {
        guard let products = try? await Product.products(for: Self.allIds) else { return [] }
        return products.map { product in
            let kind: String
            switch product.id {
            case Self.personalId: kind = "personal"
            case Self.familyId: kind = "family"
            case Self.upgradeId: kind = "upgrade"
            default: kind = "trial"
            }
            return ["kind": kind, "price": Self.roundPrice(product), "name": product.displayName]
        }
    }

    /// "$5", not "$5.00": a whole amount drops the cents, in the storefront's own
    /// currency and format. A price with cents keeps Apple's displayPrice.
    static func roundPrice(_ product: Product) -> String {
        var price = product.price
        var whole = Decimal()
        NSDecimalRound(&whole, &price, 0, .plain)
        guard whole == product.price else { return product.displayPrice }
        return product.price.formatted(product.priceFormatStyle.precision(.fractionLength(0)))
    }

    private func apply(_ next: Status) {
        let changed = next != status
        status = next
        UserDefaults.standard.set(next.ringsWhenClosed, forKey: Self.cacheKey)
        if changed { onChange?(next) }
    }

    private static func firstInstalledBeforeUnlock() async -> Bool {
        guard #available(iOS 16.0, *) else { return false }
        guard let result = try? await AppTransaction.shared,
              case .verified(let app) = result,
              app.environment == .production,
              let build = Int(app.originalAppVersion)
        else { return false }
        return build <= lastFreeBuild
    }
}

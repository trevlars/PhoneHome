import CryptoKit
import Foundation
import Security

/// End-to-end encryption of push payload contents (matches server/src/pushCrypto.ts, v1).
///
/// The device keeps one random 32-byte root secret in the Keychain (this device only)
/// and never sends it anywhere. Each Mothership gets its own key, derived with
/// HKDF-SHA256 from the root secret and that Mothership's origin, and registered with
/// it alongside the push token. Pushes carry only the call id plus AES-256-GCM
/// ciphertext of the caller name, handle, and line ids, so the push relay and Apple
/// never see who is calling whom.
///
/// Only the current Mothership's key is trusted when decrypting: ciphertext made
/// with any other key (an old or foreign Mothership) never yields a caller name.
/// `enc` = base64url(nonce[12] || ciphertext || tag[16]); AAD = call id;
/// `kid` = first 16 hex chars of SHA-256(derived key).
enum PhoneHomePushCrypto {
    private static let service = "app.phonehome.push-payload-key"
    private static let account = "v1"
    private static let hkdfSalt = Data("phonehome-push-v1".utf8)
    /// Shown when a payload is not from the current Mothership or cannot be opened.
    static let genericCaller = "PhoneHome"

    /// Key + id for the current Mothership, for registration. Never logged.
    static func activeKeyBase64() -> (key: String, kid: String)? {
        guard let derived = originKey(for: PhoneHomeMothership.loadURL()) else { return nil }
        let raw = derived.key.withUnsafeBytes { Data($0) }
        return (raw.base64EncodedString(), derived.kid)
    }

    /// Payload with decrypted fields merged in.
    /// - No `enc`: returned unchanged (cleartext from a managed hub, a direct-APNs hub,
    ///   or an older hub; the push relay strips names from self-hosted cleartext).
    /// - `enc` from the current Mothership's key: decrypted fields merged in.
    /// - Any other `enc` (foreign key, wrong call id, corrupt): caller name forced to the
    ///   generic label so CallKit still gets a report but nobody can be impersonated.
    static func decrypted(_ root: [AnyHashable: Any]) -> [AnyHashable: Any] {
        guard let enc = root["enc"] as? String, !enc.isEmpty else { return root }
        var merged = root
        merged.removeValue(forKey: "enc")
        let aad = (root["callId"] as? String) ?? ""
        if let active = originKey(for: PhoneHomeMothership.loadURL()),
           (root["kid"] as? String) == active.kid,
           let combined = base64urlDecode(enc),
           let box = try? AES.GCM.SealedBox(combined: combined),
           let plain = try? AES.GCM.open(box, using: active.key, authenticating: Data(aad.utf8)),
           let fields = try? JSONSerialization.jsonObject(with: plain) as? [String: Any] {
            for (name, value) in fields { merged[name] = value }
            return merged
        }
        // Privacy: no payload contents in logs.
        print("[PhoneHomeCallKit] push payload not from current Mothership — generic caller")
        merged["callerName"] = genericCaller
        return merged
    }

    /// HKDF-derived key for one Mothership origin (scheme://host[:port], lowercased).
    private static func originKey(for url: URL?) -> (key: SymmetricKey, kid: String)? {
        guard let url, let origin = canonicalOrigin(url), let root = rootSecret() else { return nil }
        let key = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: root),
            salt: hkdfSalt,
            info: Data(origin.utf8),
            outputByteCount: 32
        )
        let digest = SHA256.hash(data: key.withUnsafeBytes { Data($0) })
        let kid = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
        return (key, kid)
    }

    static func canonicalOrigin(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else {
            return nil
        }
        let defaultPort = scheme == "https" ? 443 : scheme == "http" ? 80 : nil
        if let port = url.port, port != defaultPort { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }

    /// Device root secret, created on first use. A new one is generated only when none
    /// exists — not when the Keychain is merely unavailable (e.g. before first unlock),
    /// which would orphan the keys already registered with Motherships.
    private static func rootSecret() -> Data? {
        let (existing, status) = readSecretWithStatus()
        if let existing { return existing }
        guard status == errSecItemNotFound else { return nil }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let data = Data(bytes)
        guard storeSecret(data) else { return nil }
        return data
    }

    private static func baseQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private static func readSecretWithStatus() -> (Data?, OSStatus) {
        var query = baseQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &out)
        guard status == errSecSuccess else { return (nil, status) }
        guard let data = out as? Data, data.count == 32 else {
            // Malformed item: treat as absent so a fresh secret replaces it.
            return (nil, errSecItemNotFound)
        }
        return (data, status)
    }

    private static func storeSecret(_ data: Data) -> Bool {
        SecItemDelete(baseQuery() as CFDictionary)
        var add = baseQuery()
        add[kSecValueData as String] = data
        // VoIP pushes arrive while the phone is locked: readable after first unlock, never synced/backed up.
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    private static func base64urlDecode(_ text: String) -> Data? {
        var b64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        return Data(base64Encoded: b64)
    }
}

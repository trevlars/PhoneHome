import Foundation

struct PhoneHomeCallEndSnapshot: Equatable {
    let callUUID: UUID
    let callId: String?
    let fromLineId: String?
    let toLineId: String?
    let answered: Bool
    let outgoing: Bool
    let localHeld: Bool
    let remoteHeld: Bool

    var hangupReason: String? {
        !outgoing && !answered ? "no-answer" : nil
    }
}

final class PhoneHomeCallEndState {
    private var snapshots: [UUID: PhoneHomeCallEndSnapshot] = [:]
    private var order: [UUID] = []

    func begin(_ snapshot: PhoneHomeCallEndSnapshot) -> (
        snapshot: PhoneHomeCallEndSnapshot,
        isFirst: Bool
    ) {
        if let existing = snapshots[snapshot.callUUID] {
            return (existing, false)
        }
        snapshots[snapshot.callUUID] = snapshot
        order.append(snapshot.callUUID)
        while order.count > 8 {
            let expired = order.removeFirst()
            snapshots.removeValue(forKey: expired)
        }
        return (snapshot, true)
    }

    func snapshot(for uuid: UUID) -> PhoneHomeCallEndSnapshot? {
        snapshots[uuid]
    }

    func isEnding(_ uuid: UUID) -> Bool {
        snapshots[uuid] != nil
    }

    func prepareForNewCall(_ uuid: UUID) {
        snapshots.removeValue(forKey: uuid)
        order.removeAll { $0 == uuid }
    }

    func removeAll() {
        snapshots.removeAll()
        order.removeAll()
    }
}

/// Call ids this process already ended. The hub never reuses a call id, so a later report
/// for one of them is a VoIP push or offer that lost the race with the Decline. Reporting it
/// to CallKit again rang for a call the hub had already finished, and nothing ever ended that
/// ring (Dec 27-28). `prepareForNewCall` clears the end snapshot, so this is kept apart.
final class PhoneHomeEndedCallIds {
    private var ids: [String] = []
    private let limit: Int

    init(limit: Int = 64) {
        self.limit = max(1, limit)
    }

    func remember(_ callId: String?) {
        guard let id = Self.key(callId) else { return }
        ids.removeAll { $0 == id }
        ids.append(id)
        if ids.count > limit {
            ids.removeFirst(ids.count - limit)
        }
    }

    func contains(_ callId: String?) -> Bool {
        guard let id = Self.key(callId) else { return false }
        return ids.contains(id)
    }

    private static func key(_ callId: String?) -> String? {
        let id = callId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return id.isEmpty ? nil : id
    }
}

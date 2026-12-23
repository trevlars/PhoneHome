import Database from "better-sqlite3";

export type ControlDb = Database.Database;

/**
 * The control plane keeps one table: Motherships that asked for push-relay
 * tokens (instance id + timestamps only — no IPs, emails, or family data).
 *
 * Databases created before the Mothership became free also hold the old
 * billing tables (organizations, subscriptions, entitlements,
 * mothership_instances, stripe_events, host_licenses, host_referrers,
 * referral_redemptions). Nothing reads or writes them any more, and they are
 * deliberately left in place: dropping them here would delete records on a
 * live host without the operator choosing to.
 */
export function openControlDb(path: string): ControlDb {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_relay_instances (
      mothership_instance_id TEXT PRIMARY KEY,
      first_seen_at TEXT NOT NULL,
      last_token_at TEXT
    );
  `);
  return db;
}

/** Register a Mothership on its first token request; later requests update last_token_at. */
export function touchPushRelayInstance(db: ControlDb, mothershipInstanceId: string): { firstSeenAt: string } {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO push_relay_instances (mothership_instance_id, first_seen_at, last_token_at)
     VALUES (?, ?, ?)
     ON CONFLICT(mothership_instance_id) DO UPDATE SET last_token_at = excluded.last_token_at`
  ).run(mothershipInstanceId, now, now);
  const row = db
    .prepare(`SELECT first_seen_at FROM push_relay_instances WHERE mothership_instance_id = ?`)
    .get(mothershipInstanceId) as { first_seen_at: string };
  return { firstSeenAt: row.first_seen_at };
}

export function pushRelayInstanceKnown(db: ControlDb, mothershipInstanceId: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM push_relay_instances WHERE mothership_instance_id = ?`).get(mothershipInstanceId)
  );
}

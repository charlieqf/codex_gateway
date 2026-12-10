// Run through manage-r760-gateway-control.py after a verified online backup.
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');

const PLAN_IDS = ['plan_internal_high_quota_v1', 'plan_internal_high_quota_image_v1'];
const HIGH_QUOTA_PLANS = [...PLAN_IDS, 'plan_internal_elevated_quota_image_v1'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function updateInternalLimits(db, input, raiseMonthly) {
  const planIds = raiseMonthly ? HIGH_QUOTA_PLANS : PLAN_IDS;
  const operation = raiseMonthly ? 'raise-internal-token-limits' : 'raise-internal-daily-limits';
  if (typeof input.apply !== 'boolean' || typeof input.reason !== 'string' ||
      !input.reason.trim() || input.reason.length > 500 ||
      (input.apply && !/^[a-f0-9]{64}$/.test(input.expectedRevision))) {
    throw new Error('Reason and reviewed revision are required');
  }
  db.exec(input.apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const now = new Date().toISOString();
    const readPlans = () => db.prepare('SELECT * FROM plans ORDER BY id').all();
    const readEntitlements = () => db.prepare('SELECT * FROM entitlements ORDER BY id').all();
    // Never load credential hashes, encrypted keys or secret-bearing fields.
    const readCredentials = () => db.prepare('SELECT id,subject_id,rate_json,revoked_at,expires_at FROM access_credentials ORDER BY id').all();
    const plans = readPlans();
    const entitlements = readEntitlements();
    const credentials = readCredentials();
    const selectedPlans = planIds.map(id => {
      const plan = plans.find(p => p.id === id && p.state === 'active');
      if (!plan) throw new Error('Active internal plan missing');
      return plan;
    });
    // Include scheduled renewals and paused grants, even for disabled accounts.
    // Cancelled/expired grants remain historical records.
    const eligible = entitlements.filter(e => planIds.includes(e.plan_id) &&
      ['active', 'paused', 'scheduled'].includes(e.state) && (!e.period_end || e.period_end > now));
    const internalSubjects = new Set(eligible.map(e => e.subject_id));
    const internalCredentials = credentials.filter(c => internalSubjects.has(c.subject_id) && c.revoked_at === null);
    const revision = hash({ operation, plans: selectedPlans, entitlements: eligible, credentials: internalCredentials });
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
      throw new Error('Internal policies or entitlement cohort changed since preview');
    }
    function targetPolicy(policy) {
      if (raiseMonthly) {
        const next = { ...policy };
        for (const [field, floor] of [['tokensPerDay', 100_000_000], ['tokensPerMonth', 1_000_000_000]]) {
          if (policy[field] === null) continue; // An unlimited allowance is already above the floor.
          if (!Number.isSafeInteger(policy[field]) || policy[field] < 0) throw new Error('Invalid ' + field);
          next[field] = Math.max(policy[field], floor);
        }
        return next;
      }
      if (!Number.isSafeInteger(policy.tokensPerMonth) || policy.tokensPerMonth < 50000000 ||
          ![20000000, 50000000].includes(policy.tokensPerDay)) {
        throw new Error('Expected internal 20m/50m daily and sufficient monthly policy');
      }
      return { ...policy, tokensPerDay: 50000000 };
    }
    function changes(rows, column) {
      return rows.flatMap(row => {
        const before = JSON.parse(row[column]);
        const after = targetPolicy(before);
        if (before.tokensPerDay === after.tokensPerDay && before.tokensPerMonth === after.tokensPerMonth) return [];
        return [{ before: row, after: { ...row, [column]: JSON.stringify(after) } }];
      });
    }
    const planChanges = changes(selectedPlans, 'policy_json');
    const entitlementChanges = changes(eligible, 'policy_snapshot_json');
    const credentialChanges = internalCredentials.flatMap(c => {
      const rate = c.rate_json ? JSON.parse(c.rate_json) : null;
      const daily = rate?.token?.tokensPerDay;
      if (raiseMonthly) {
        const monthly = rate?.token?.tokensPerMonth;
        if ((daily != null && daily < 100_000_000) || (monthly != null && monthly < 1_000_000_000)) {
          throw new Error('Credential override below new policy; review separately');
        }
        return [];
      }
      if (daily === null || daily === undefined || (Number.isSafeInteger(daily) && daily >= 50000000)) return [];
      if (daily !== 20000000) throw new Error('Unexpected credential daily override; review separately');
      return [{ before: c, after: { ...c, rate_json: JSON.stringify({ ...rate,
        token: { ...rate.token, tokensPerDay: 50000000 } }) } }];
    });
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_plans_policy_immutable'").get();
    if (trigger?.sql.replace(/\s+/g, ' ').trim() !==
        "CREATE TRIGGER trg_plans_policy_immutable BEFORE UPDATE OF policy_json ON plans BEGIN SELECT RAISE(ABORT, 'plans.policy_json is immutable'); END") {
      throw new Error('Unexpected plan immutability trigger');
    }
    const result = {
      applied: input.apply, revision, plans_changed: planChanges.length,
      entitlements_changed: entitlementChanges.length,
      subjects_changed: new Set(entitlementChanges.map(c => c.before.subject_id)).size,
      credentials_changed: credentialChanges.length,
      policies: selectedPlans.map(p => {
        const target = targetPolicy(JSON.parse(p.policy_json));
        return { plan_id: p.id, monthly: target.tokensPerMonth, daily_after: target.tokensPerDay,
          entitlements_changed: entitlementChanges.filter(c => c.before.plan_id === p.id).length };
      }),
      ...(!raiseMonthly && { monthly_limits_preserved: true }), usage_preserved: true, credits_preserved: true
    };
    if (!input.apply) { db.exec('ROLLBACK'); return result; }
    if (!planChanges.length && !entitlementChanges.length && !credentialChanges.length) throw new Error('Limits are already raised');
    // The write lock covers both templates and snapshots, including restoration
    // of the exact trigger. Any failure rolls back DDL, policy changes and audit.
    db.exec('DROP TRIGGER trg_plans_policy_immutable');
    for (const c of planChanges) {
      if (db.prepare('UPDATE plans SET policy_json=? WHERE id=? AND policy_json=?')
        .run(c.after.policy_json, c.before.id, c.before.policy_json).changes !== 1) throw new Error('Plan update failed');
    }
    db.exec(trigger.sql);
    for (const c of entitlementChanges) {
      if (db.prepare('UPDATE entitlements SET policy_snapshot_json=? WHERE id=? AND policy_snapshot_json=?')
        .run(c.after.policy_snapshot_json, c.before.id, c.before.policy_snapshot_json).changes !== 1) {
        throw new Error('Entitlement update failed');
      }
    }
    for (const c of credentialChanges) {
      if (db.prepare('UPDATE access_credentials SET rate_json=? WHERE id=? AND rate_json=?')
        .run(c.after.rate_json, c.before.id, c.before.rate_json).changes !== 1) throw new Error('Credential update failed');
    }
    const expectedRows = (rows, changes) => {
      const replacements = new Map(changes.map(c => [c.before.id, c.after]));
      return rows.map(row => replacements.get(row.id) ?? row);
    };
    if (hash(readPlans()) !== hash(expectedRows(plans, planChanges)) ||
        hash(readEntitlements()) !== hash(expectedRows(entitlements, entitlementChanges)) ||
        hash(readCredentials()) !== hash(expectedRows(credentials, credentialChanges)) ||
        db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_plans_policy_immutable'").get()?.sql !== trigger.sql) {
      throw new Error('Post-write policy preservation check failed');
    }
    const auditId = `audit_${randomUUID().replaceAll('-', '')}`;
    db.prepare(`INSERT INTO admin_audit_events (id,action,status,params_json,created_at) VALUES (?,?,?,?,?)`)
      .run(auditId, 'plan-token-policy-update', 'success', JSON.stringify({ ...result,
        operation, reason: input.reason,
        plans: planChanges, entitlements: entitlementChanges, credentials: credentialChanges }), now);
    db.exec('COMMIT');
    return { ...result, audit_id: auditId, completed_at: now };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const raiseInternalDailyLimits = (db, input) => updateInternalLimits(db, input, false);
const raiseInternalTokenLimits = (db, input) => updateInternalLimits(db, input, true);
module.exports = { raiseInternalDailyLimits, raiseInternalTokenLimits };
const encoded = process.env.R760_INTERNAL_TOKEN_LIMITS_B64 || process.env.R760_INTERNAL_DAILY_LIMITS_B64;
if (encoded) {
  const input = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const db = new DatabaseSync('/var/lib/codex-gateway/gateway.db', { readOnly: !input.apply });
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000');
  if (!input.apply) db.exec('PRAGMA query_only=ON');
  try { console.log(JSON.stringify(updateInternalLimits(db, input, Boolean(process.env.R760_INTERNAL_TOKEN_LIMITS_B64)))); }
  finally { db.close(); }
}

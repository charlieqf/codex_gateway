import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "@codex-gateway/store-sqlite";
import { it, expect } from "vitest";
import { dashboardQuery, readDashboard } from "./token-dashboard-data.js";

const now = new Date("2026-12-31T12:00:00Z");
const period = { from: "2026-12-29", to: "2026-12-30" };

it("validates a Beijing period and refuses invalid or excessive detail queries", () => {
  expect(dashboardQuery(period, now)).toMatchObject({
    start: "2026-12-28T16:00:00.000Z", end: "2026-12-30T16:00:00.000Z"
  });
  for (const bad of [{from:"2026-11-31"},{to:"2027-01-01"},{from:"2026-09-01"},{page:-1},{subject:""}])
    expect(() => dashboardQuery({...period,...bad}, now)).toThrow();
});

it("reconciles daily usage with request details, separates Free usage, membership and actual payment", () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-dashboard-"));
  const path = join(dir, "gateway.db");
  const store = createSqliteStore({ path });
  const roster = "姓名\t手机号\n甲\t13800000001";
  const query = (filters = {}) => readDashboard(path, roster, dashboardQuery({...period,...filters}, now));
  try {
    store.database.exec(`
      INSERT INTO subjects(id,label,phone_number,state,created_at) VALUES
        ('team','a','+8613800000001','active','2026-01-01'),
        ('new','b',NULL,'active','2026-01-01'),
        ('paid','c',NULL,'active','2026-01-01'),
        ('old','d',NULL,'active','2026-01-01');
      UPDATE subjects SET name='李明',display_name='Li Ming' WHERE id='paid';
      UPDATE subjects SET display_name='用户 0123' WHERE id='new';
      INSERT INTO external_subject_registrations(provider,external_user_id,phone_number,state,subject_id,request_id,created_at,updated_at)
        VALUES ('medevidence_billing','customer_13','13800000002','linked','paid','link','2026-01-01','2026-01-01');
      INSERT INTO plans(id,display_name,policy_json,scope_allowlist_json,state,created_at)
        VALUES ('plan_free_once_1m_v1','free','{}','[]','active','2026-01-01'),
               ('plan_paid_monthly_v1','paid','{}','[]','active','2026-01-01');
      INSERT INTO entitlements(id,subject_id,plan_id,policy_snapshot_json,scope_allowlist_json,period_kind,period_start,state,created_at)
        VALUES ('grant','paid','plan_free_once_1m_v1','{"tokensTotal":5000000}','[]','unlimited','2026-01-01','active','2026-01-01'),
               ('retail','paid','plan_paid_monthly_v1','{}','[]','monthly','2026-12-29','active','2026-12-29'),
               ('ended','old','plan_paid_monthly_v1','{}','[]','monthly','2026-11-01','expired','2026-11-01');
      INSERT INTO entitlement_token_windows(entitlement_id,window_kind,window_start,total_tokens,updated_at)
        VALUES ('grant','period','2026-01-01',4000000,'2026-12-29');
      INSERT INTO billing_events(id,idempotency_key,payload_hash,provider,external_order_id,event_type,subject_id,
        entitlement_id,plan_id,status,amount_minor,metadata_json,created_at) VALUES
        ('e','e','a','medevidence_billing','1','purchase','paid','retail','plan_paid_monthly_v1','applied',1200,
         '{"paid_at":"2026-12-29T22:00:00+08:00"}','2026-12-30'),
        ('o','o','b','medevidence_billing','2','purchase','old','ended','plan_paid_monthly_v1','applied',1200,NULL,'2026-11-01');
      INSERT INTO access_credentials(id,prefix,hash,subject_id,label,scope,expires_at,rate_json,created_at)
        VALUES ('key','test','fixture','paid','a','code','2027-01-01','{}','2026-01-01');
      INSERT INTO request_events(request_id,subject_id,started_at,status,public_model_id,client_session_id,client_message_id,total_tokens,estimated_tokens)
        VALUES ('q1','paid','2026-12-28T16:00:00.000Z','ok','a','ses','question',400,42),
               ('q2','paid','2026-12-29T16:00:00.000Z','error','b','ses','question',NULL,88),
               ('q3','paid','2026-12-29T16:00:01.000Z','error','b',NULL,NULL,20,0),
               ('q4','paid','2026-12-30T16:00:00.000Z','ok','a','other',NULL,123,0),
               ('q5','paid','2026-12-31T00:00:00.000Z','error','a','other',NULL,0,0),
               ('q6','new','2026-12-29T16:00:01.000Z','ok',NULL,NULL,NULL,10,0);
      UPDATE request_events SET reservation_id='r1' WHERE request_id='q1';
      UPDATE request_events SET session_id='legacy' WHERE request_id='q3';
      INSERT INTO token_reservations(id,request_id,kind,credential_id,subject_id,scope,created_at,finalized_at,
        final_total_tokens,final_usage_source,charge_policy_snapshot,minute_window_start,day_window_start,month_window_start)
        VALUES ('r1','q1','reservation','key','paid','code','2026-12-29','2026-12-29',230000,'provider','none','m','d','M'),
               ('r3','q3','reservation','key','paid','code','2026-12-30',NULL,0,NULL,'none','m','d','M');
    `);
    const report = query();
    if (!("users" in report)) throw Error("expected overview");
    expect(report.users).toHaveLength(4);
    expect(report.users[0]).toMatchObject({
      id:"paid", userId:"customer_13", name:"李明", displayName:"Li Ming", phone:"13800000002",
      kind:"paid", tokens:230088, estimated:88, calls:3, pending:1, successes:1,
      used:4000000, remaining:1000000, ratio:0.8, firstPaid:"2026-12-29T14:00:00.000Z",
      converted:true, lastActive:"2026-12-30T16:00:00.000Z",
      daily:[{date:"2026-12-29",tokens:230000},{date:"2026-12-30",tokens:88}]
    });
    expect(report.users.find(u => u.id==="team")).toMatchObject({kind:"internal", name:"甲", phone:"13800000001", tokens:0});
    expect(report.users.find(u => u.id==="old")).toMatchObject({kind:"free", firstPaid:null, pendingPayment:true});
    expect(report.users.find(u => u.id==="new")).toMatchObject({kind:"free", name:null, displayName:"用户 0123", phone:null, lastActive:null, ratio:null});
    expect(query({subject:"paid",session:"ses"})).toMatchObject({more:false,rows:[
      {request_id:"q2",tokens:88},{request_id:"q1",tokens:230000}
    ]});
    expect(query({subject:"paid",session:"legacy"})).toMatchObject({rows:[{request_id:"q3",tokens:null}]});
    expect(() => readDashboard(path, "", dashboardQuery(period,now))).toThrow(/名单/);
  } finally {
    store.close();
    rmSync(dir, {recursive:true,force:true});
  }
});

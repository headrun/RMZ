// Independent synthetic probes for SELECT policies. No credentials, contact data,
// raw pass, charge or externally routable message enters either cluster.
export const fixtures = {
  'access-and-safety': {
    role: 'access-worker', table: 'campus_passes',
    row: "(tenant_id,campus_id,pass_id,holder_id) VALUES ('tenant-a','campus-a','resource-a','holder-a')",
  },
  bookings: {
    role: 'employee', table: 'booking_slots',
    row: `(tenant_id,campus_id,tower_id,slot_id,resource_id,kind,label,starts_at,ends_at,first_unit,tenant_quota,
           owner,allocation,evidence_id,verified_until,price_paise)
          VALUES ('tenant-a','campus-a','resource-a','slot-a','court-a','COURT','Practice','2030-01-01T09:00Z',
                  '2030-01-01T10:00Z',1,1,'PLATFORM','DEDICATED','proof-a','2030-01-01T11:00Z',0)`,
  },
  'content-and-community': {
    role: 'content', table: 'content_publications',
    row: `(tenant_id,campus_id,id,publication_key,owner_role,owner_resource_id,grant_id,grant_version,title,content)
          VALUES ('tenant-a','campus-a','draft-a','publication-a','content','resource-a','grant-a',1,'Practice','{"kind":"NEWS"}')`,
  },
  events: {
    role: 'organiser', table: 'event_organisers',
    row: "(tenant_id,campus_id,organiser_id,version,active) VALUES ('tenant-a','campus-a','resource-a',1,true)",
  },
  'food-ordering': {
    role: 'employee', table: 'food_outlets',
    row: "(tenant_id,campus_id,outlet_id,name,connector_id,source_revision,synced_at) VALUES ('tenant-a','campus-a','resource-a','Practice','fixture-a',1,now())",
  },
  'identity-and-tenancy': {
    role: 'identity-provision', table: 'identity_sites', resource: 'tenant-a',
    row: "(tenant_id,campus_id,registration_ref,appointment_id,first_admin_ref) VALUES ('tenant-a','campus-a','registration-a','appointment-a','admin-a')",
  },
  mobility: {
    role: 'employee', table: 'mobility_vehicles',
    row: `(tenant_id,campus_id,resource_id,id,owner_id,grant_id,plate_ref,verified_at)
          VALUES ('tenant-a','campus-a','resource-a','vehicle-a','actor-a','grant-a','reference-a',now())`,
  },
  notifications: {
    role: 'notification-worker', table: 'notification_templates',
    row: `(tenant_id,campus_id,resource_id,id,version,channel,purpose,sender_ref,approval_ref,approved_at)
          VALUES ('tenant-a','campus-a','resource-a','template-a',1,'PUSH','practice','sender-a','approval-a',now())`,
  },
  'payments-and-finance': {
    role: 'outlet', table: 'finance_terms',
    row: `(tenant_id,campus_id,partner_id,partner_kind,terms_id,version,effective_at,approval_id,rules_id,partner_share_bps,due_basis,delay_days)
          VALUES ('tenant-a','campus-a','resource-a','OUTLET','terms-a',1,now(),'approval-a','rules-a',9000,'FULFILMENT',1)`,
  },
  reporting: {
    role: 'finance', table: 'report_snapshots',
    row: `(tenant_id,campus_id,resource_id,audience_role,report_type,business_day,version,as_of,freshness,metrics)
          VALUES ('tenant-a','campus-a','resource-a','finance','FINANCE_DAILY','2030-01-01',1,now(),'CURRENT','{"type":"FINANCE_DAILY"}')`,
  },
  'runner-delivery': {
    role: 'outlet', table: 'delivery_jobs',
    row: "(tenant_id,campus_id,delivery_id,order_id,outlet_id,customer_id,food_version) VALUES ('tenant-a','campus-a','delivery-a','order-a','resource-a','actor-a',1)",
  },
  'visitors-and-parcels': {
    role: 'reception', table: 'visit_policies',
    row: "(tenant_id,campus_id,visit_type,version) VALUES ('tenant-a','campus-a','GUEST',1)",
  },
  'workplace-services': {
    role: 'site-admin', table: 'workplace_maps',
    row: "(tenant_id,campus_id,resource_id,version,approved_at) VALUES ('tenant-a','campus-a','resource-a',1,now())",
  },
};

export const commonTables = ['audit', 'idempotency', 'processed_events', 'outbox_events'];

export function seed(fixture, database) {
  const { role, resource = 'resource-a', table, row } = fixture;
  // Load as scratch administrator so fixture setup is independent of read policies.
  return `BEGIN;
    SET LOCAL app.tenant_id = 'tenant-a';
    SET LOCAL app.campus_id = 'campus-a';
    SET LOCAL app.actor_id = 'actor-a';
    SET LOCAL app.role = '${role}';
    SET LOCAL app.resource_id = '${resource}';
    SET LOCAL app.grant_id = 'grant-a';
    SET LOCAL app.grant_version = '1';
    SET LOCAL app.shift_id = 'shift-a';
    INSERT INTO audit (tenant_id,campus_id,event_id,request_id,app,action,outcome,reason)
    VALUES ('tenant-a','campus-a','event-a','request-a','${database}','restore','ALLOWED','practice'),
           ('tenant-b','campus-a','event-b','request-b','${database}','restore','ALLOWED','practice'),
           ('tenant-a','campus-b','event-c','request-c','${database}','restore','ALLOWED','practice');
    INSERT INTO idempotency (operation,operation_id,request_digest,outcome)
      VALUES ('restore','synthetic-operation-00001',repeat('a',64),'{"accepted":true}');
    INSERT INTO processed_events (consumer,source,event_id,payload_digest)
      VALUES ('${database}','fixture','event-a',repeat('b',64));
    INSERT INTO outbox_events (business_key,envelope) VALUES ('check-a',
      '{"specversion":"1.0","datacontenttype":"application/json","tenantid":"tenant-a",
        "campusid":"campus-a","source":"fixture","type":"synthetic.restore","id":"event-a",
        "subject":"resource-a","time":"2030-01-01T00:00:00Z","correlationid":"corr-a",
        "causationid":"cause-a","schemaversion":"1.0.0","entityversion":1,"data":{}}');
    INSERT INTO ${table} ${row};
    COMMIT;`;
}

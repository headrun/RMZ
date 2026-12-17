mock_provider "google" {}
mock_provider "google" {
  alias = "security"
}
mock_provider "google" {
  alias = "recovery"
}

variables {
  deployment = {
    environment     = "nonprod"
    workload        = "synthetic-workload"
    workload_number = "111111111111"
    recovery        = "synthetic-recovery"
    security        = "synthetic-security"
    deployers = {
      workload = "tf-workload@synthetic-workload.iam.gserviceaccount.com"
      security = "tf-security@synthetic-security.iam.gserviceaccount.com"
      recovery = "tf-recovery@synthetic-recovery.iam.gserviceaccount.com"
    }
  }
  release = {
    for name in [
      "api-edge-bff", "rmz-portal", "tenant-portal", "partner-portal", "visitor",
      "identity-and-tenancy", "notifications", "access-and-safety", "mobility", "visitors-and-parcels",
      "food-ordering", "runner-delivery", "payments-and-finance", "content-and-community",
      "workplace-services", "bookings", "events", "reporting"
      ] : name => {
      image             = "asia-south1-docker.pkg.dev/synthetic-workload/test/${name}@sha256:${sha256(name)}"
      max_instances     = 3
      pool_per_instance = contains(["api-edge-bff", "rmz-portal", "tenant-portal", "partner-portal", "visitor"], name) ? 0 : 2
    }
  }
  edge = {
    armor_policy_name = "test-protection"
    web_hosts = {
      rmz-portal     = "admin.test.invalid"
      tenant-portal  = "tenant.test.invalid"
      partner-portal = "partner.test.invalid"
      visitor        = "visitor.test.invalid"
    }
  }
  sql_limits = {
    sql-a = { ceiling = 85, jobs = 5, reserve = 20 }
    sql-b = { ceiling = 121, jobs = 5, reserve = 20 }
  }
  authority_generation     = 17
  analytics_retention_days = 30
}

run "normal" {
  command = plan
  assert {
    condition = (
      length(google_cloud_run_v2_service.app) == 36 &&
      length(google_service_account.runtime) == 36 &&
      length(google_compute_region_network_endpoint_group.ingress) == 5 &&
      alltrue([for route in google_compute_region_network_endpoint_group.ingress : route.region == "asia-south1"]) &&
      alltrue([for backend in google_compute_backend_service.ingress :
        !backend.enable_cdn && length(backend.backend) == 1 && endswith(backend.security_policy, "/test-protection")
      ]) &&
      alltrue([for svc in google_cloud_run_v2_service.app :
        !svc.invoker_iam_disabled && svc.ingress != "INGRESS_TRAFFIC_ALL" &&
        svc.template[0].execution_environment == "EXECUTION_ENVIRONMENT_GEN2"
      ])
    )
    error_message = "Expect separate Gen2 workloads, no public direct ingress and only five Mumbai backends."
  }
  assert {
    condition = (
      toset([for item in google_cloud_run_v2_service.app : item.name
        if item.location == "asia-south2" && item.template[0].scaling[0].min_instance_count > 0
      ]) == toset(["api-edge-bff", "identity-and-tenancy", "access-and-safety"]) &&
      alltrue([for svc in google_cloud_run_v2_service.app :
        svc.default_uri_disabled && svc.ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY" &&
        svc.template[0].vpc_access[0].egress == "ALL_TRAFFIC" &&
        contains(svc.template[0].vpc_access[0].network_interfaces[0].tags, "rmz-standby") &&
        { for e in svc.template[0].containers[0].env : e.name => e.value } == {
          RMZ_DEPLOYMENT_MODE = "standby", RMZ_EXPECTED_GENERATION = "0", RMZ_SQL_POOL_LIMIT = "0", RMZ_REDIS_MODE = "bypass"
        }
        if svc.location == "asia-south2"
      ]) &&
      google_compute_router_nat.egress.region == "asia-south1" &&
      length(google_compute_router_nat.egress.subnetwork) == 1 &&
      google_compute_router_nat.egress.source_subnetwork_ip_ranges_to_nat == "LIST_OF_SUBNETWORKS" &&
      google_compute_firewall.standby.priority == 0 &&
      contains(google_compute_firewall.standby.target_tags, "rmz-standby") &&
      one(google_compute_firewall.standby.deny).protocol == "all" &&
      google_redis_instance.hints.region == "asia-south1" &&
      google_redis_instance.hints.memory_size_gb == 2 && google_redis_instance.hints.tier == "STANDARD_HA" &&
      google_redis_instance.hints.auth_enabled && google_redis_instance.hints.transit_encryption_mode == "SERVER_AUTHENTICATION"
    )
    error_message = "Delhi must have three warm images with no writer, cache, dispatch path or normal traffic."
  }
  assert {
    condition = (
      length(google_sql_database.domain) == 13 &&
      length(distinct([for db in google_sql_database.domain : db.name])) == 13 &&
      length([for db in google_sql_database.domain : db if db.instance == "rmz-sql-a-mum"]) == 5 &&
      length([for db in google_sql_database.domain : db if db.instance == "rmz-sql-b-mum"]) == 8 &&
      length(google_sql_database_instance.writer) == 2 && length(google_sql_database_instance.replica) == 2 &&
      alltrue([for db in google_sql_database_instance.writer :
        db.region == "asia-south1" && db.settings[0].availability_type == "REGIONAL" &&
        db.settings[0].backup_configuration[0].point_in_time_recovery_enabled &&
        db.settings[0].backup_configuration[0].transaction_log_retention_days == 7
      ]) &&
      alltrue([for id, db in google_sql_database_instance.replica :
        db.region == "asia-south2" && db.master_instance_name == google_sql_database_instance.writer[id].name
      ]) &&
      alltrue([for db in concat(values(google_sql_database_instance.writer), values(google_sql_database_instance.replica)) :
        db.database_version == "POSTGRES_16" && db.settings[0].edition == "ENTERPRISE" &&
        db.settings[0].tier == "db-custom-4-16384" && db.settings[0].disk_size == 256 &&
        !db.settings[0].ip_configuration[0].ipv4_enabled && db.settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY"
      ]) &&
      length(google_sql_user.runtime) == 0 && length(google_project_iam_member.sql) == 0
    )
    error_message = "Private databases, Mumbai HA, ordinary Delhi replicas and empty pre-bootstrap login grants are required."
  }
  assert {
    condition = (
      google_backup_dr_backup_vault.protected.project == "synthetic-recovery" &&
      google_backup_dr_backup_vault.protected.location == "asia-south2" &&
      google_backup_dr_backup_vault.protected.backup_minimum_enforced_retention_duration == "3024000s" &&
      google_backup_dr_backup_plan.sql["mum"].location == "asia-south1" &&
      google_backup_dr_backup_plan.sql["mum"].backup_rules[0].standard_schedule[0].recurrence_type == "DAILY" &&
      google_backup_dr_backup_plan.sql["mum"].backup_rules[0].backup_retention_days == 35 &&
      google_backup_dr_backup_plan.sql["mum"].log_retention_days == 7 &&
      length(google_backup_dr_backup_plan_association.writer) == 2 &&
      alltrue([for id, assoc in google_backup_dr_backup_plan_association.writer :
        assoc.location == "asia-south1" && assoc.resource == "projects/synthetic-workload/instances/rmz-${id}-mum"
      ])
    )
    error_message = "Protect both Mumbai instances once, retain 35 days in Delhi and leave the recovery plan unattached."
  }
  assert {
    condition = (
      google_pubsub_topic.events.message_retention_duration == "604800s" &&
      alltrue([for topic in concat([google_pubsub_topic.events], values(google_pubsub_topic.dead_letters)) :
        topic.message_storage_policy[0].enforce_in_transit &&
        toset(topic.message_storage_policy[0].allowed_persistence_regions) == toset(["asia-south1", "asia-south2"])
      ]) &&
      google_bigquery_dataset.raw.location == "asia-south1" &&
      length(google_bigquery_dataset.raw.access) == 1 &&
      one(google_bigquery_dataset.raw.access).role == "OWNER" &&
      toset(google_project_iam_custom_role.append.permissions) == toset(["bigquery.tables.get", "bigquery.tables.updateData"]) &&
      google_bigquery_table.events.time_partitioning[0].expiration_ms == 2592000000 &&
      google_pubsub_subscription.sink["bigquery"].bigquery_config[0].table == "synthetic-workload.rmz_raw.events" &&
      length(google_pubsub_subscription.sink["rmz"].bigquery_config) == 0 &&
      length(google_pubsub_subscription.triage) == 2 && length(google_pubsub_subscription_iam_member.forward) == 2 &&
      length(google_pubsub_topic_iam_member.forward) == 2 &&
      alltrue([for sink in google_pubsub_subscription.sink : length(sink.dead_letter_policy) == 1]) &&
      alltrue([for bucket in google_logging_project_bucket_config.evidence :
        bucket.project == "synthetic-security" && bucket.location == "asia-south1" && !bucket.locked
      ])
    )
    error_message = "Require regional analytics with independent backlogs, triage IAM and separate evidence custody."
  }
}

run "after_migrations" {
  command = plan
  variables {
    provisioned_database_roles = [for name, release in var.release : name if release.pool_per_instance > 0]
    lock_reviewed_logs         = true
  }
  assert {
    condition = (
      length(google_sql_user.runtime) == 13 && length(google_project_iam_member.sql) == 26 &&
      alltrue([for name, principal in google_sql_user.runtime :
        principal.type == "CLOUD_IAM_SERVICE_ACCOUNT" &&
        one(principal.database_roles) == "app_${replace(name, "-", "_")}" &&
        principal.instance == google_sql_database.domain[name].instance
      ]) &&
      alltrue([for grant in google_project_iam_member.sql :
        length(grant.condition) == 1 && endswith(grant.condition[0].expression, "-mum'")
      ]) &&
      alltrue([for item in google_cloud_run_v2_service.app :
        contains([for entry in item.template[0].containers[0].env : entry.name], "RMZ_SQL_WRITER") ==
        (item.location == "asia-south1" && contains(var.provisioned_database_roles, item.name))
      ]) &&
      alltrue([for bucket in google_logging_project_bucket_config.evidence : bucket.locked])
    )
    error_message = "Only the service's active regional identity may acquire its own migrated role."
  }
}

run "deny_shared_custody" {
  command = plan
  variables {
    deployment = merge(var.deployment, {
      recovery  = var.deployment.workload
      deployers = merge(var.deployment.deployers, { recovery = var.deployment.deployers.workload })
    })
  }
  expect_failures = [var.deployment]
}

run "deny_unreviewed_image" {
  command = plan
  variables {
    release = merge(var.release, {
      bookings = merge(var.release.bookings, { image = "asia-south1-docker.pkg.dev/synthetic-workload/test/bookings:latest" })
    })
  }
  expect_failures = [var.release]
}

run "deny_overlapping_revision_saturation" {
  command = plan
  variables {
    sql_limits = merge(var.sql_limits, { sql-b = { ceiling = 120, jobs = 5, reserve = 20 } })
  }
  expect_failures = [var.sql_limits]
}

run "deny_gateway_database_access" {
  command = plan
  variables {
    provisioned_database_roles = ["api-edge-bff"]
  }
  expect_failures = [var.provisioned_database_roles]
}

run "deny_wildcard_host" {
  command = plan
  variables {
    edge = merge(var.edge, { web_hosts = merge(var.edge.web_hosts, { visitor = "*.test.invalid" }) })
  }
  expect_failures = [var.edge]
}

run "deny_missing_generation" {
  command = plan
  variables {
    authority_generation = 0
  }
  expect_failures = [var.authority_generation]
}

run "deny_environment_confusion" {
  command = plan
  variables {
    deployment = merge(var.deployment, {
      recovery  = "rmz-campus-prod"
      deployers = merge(var.deployment.deployers, { recovery = "tf-recovery@rmz-campus-prod.iam.gserviceaccount.com" })
    })
  }
  expect_failures = [var.deployment]
}

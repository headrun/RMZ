resource "google_backup_dr_backup_vault" "protected" {
  provider                                   = google.recovery
  project                                    = var.deployment.recovery
  backup_vault_id                            = "rmz-${var.deployment.environment}-sql"
  location                                   = local.standby
  access_restriction                         = "WITHIN_ORGANIZATION"
  backup_minimum_enforced_retention_duration = "${local.matrix.backups.retentionDays * 86400}s"
  deletion_policy                            = "PREVENT"
  labels                                     = local.labels
}

# A plan in the source region controls enhanced backups. The second plan
# remains unattached until a fenced DR handover is separately authorised.
resource "google_backup_dr_backup_plan" "sql" {
  provider           = google.recovery
  for_each           = local.regions
  project            = var.deployment.recovery
  backup_plan_id     = "rmz-${var.deployment.environment}-sql-${each.key}"
  location           = each.value
  backup_vault       = google_backup_dr_backup_vault.protected.id
  resource_type      = "sqladmin.googleapis.com/Instance"
  log_retention_days = local.matrix.backups.continuousPitrDaysInWriterRegion
  deletion_policy    = "PREVENT"
  backup_rules {
    rule_id               = "daily"
    backup_retention_days = local.matrix.backups.retentionDays
    standard_schedule {
      recurrence_type = "DAILY"
      time_zone       = "Asia/Kolkata"
      backup_window {
        start_hour_of_day = 0
        end_hour_of_day   = 6
      }
    }
  }
}

resource "google_project_iam_member" "backup_operator" {
  project = local.project
  role    = "roles/backupdr.cloudSqlOperator"
  member  = "serviceAccount:${google_backup_dr_backup_vault.protected.service_account}"
}

resource "google_backup_dr_backup_plan_association" "writer" {
  for_each                   = local.primaries
  project                    = local.project
  location                   = local.active
  backup_plan_association_id = "rmz-${each.key}-daily"
  backup_plan                = google_backup_dr_backup_plan.sql["mum"].id
  resource_type              = "sqladmin.googleapis.com/Instance"
  resource                   = "projects/${local.project}/instances/${google_sql_database_instance.writer[each.key].name}"
  deletion_policy            = "PREVENT"
  depends_on                 = [google_project_iam_member.backup_operator]
}

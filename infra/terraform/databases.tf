locals {
  shape = local.matrix.sql.shapePerNode
  tier  = "db-custom-${local.shape.vcpu}-${local.shape.ramGiB * 1024}"
  flags = {
    "cloudsql.iam_authentication" = "on"
    "cloudsql.enable_pgaudit"     = "on"
  }
}

resource "google_sql_database_instance" "writer" {
  for_each            = local.primaries
  project             = local.project
  name                = "rmz-${each.key}-mum"
  region              = local.active
  database_version    = "POSTGRES_16"
  deletion_protection = true
  settings {
    edition                     = "ENTERPRISE"
    tier                        = local.tier
    availability_type           = "REGIONAL"
    disk_type                   = "PD_SSD"
    disk_size                   = local.shape.ssdGiB
    deletion_protection_enabled = true
    user_labels                 = local.labels
    dynamic "database_flags" {
      for_each = local.flags
      content {
        name  = database_flags.key
        value = database_flags.value
      }
    }
    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.private.id
      ssl_mode        = "ENCRYPTED_ONLY"
    }
    # Enable PITR from bootstrap. The enhanced plan below owns daily retention.
    backup_configuration {
      enabled                        = true
      location                       = local.active
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = local.matrix.backups.continuousPitrDaysInWriterRegion
    }
  }
  depends_on = [google_service_networking_connection.services]
}

resource "google_sql_database_instance" "replica" {
  for_each             = local.primaries
  project              = local.project
  name                 = "rmz-${each.key}-del"
  region               = local.standby
  database_version     = "POSTGRES_16"
  master_instance_name = google_sql_database_instance.writer[each.key].name
  deletion_protection  = true
  settings {
    edition           = "ENTERPRISE"
    tier              = local.tier
    availability_type = "ZONAL"
    disk_type         = "PD_SSD"
    disk_size         = local.shape.ssdGiB
    user_labels       = local.labels
    dynamic "database_flags" {
      for_each = local.flags
      content {
        name  = database_flags.key
        value = database_flags.value
      }
    }
    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.private.id
      ssl_mode        = "ENCRYPTED_ONLY"
    }
  }
}

resource "google_sql_database" "domain" {
  for_each        = local.services
  project         = local.project
  name            = each.value.database
  instance        = google_sql_database_instance.writer[each.value.primary].name
  deletion_policy = "PREVENT"
}

# Bootstrap migrations separately with a non-runtime identity. No password or
# broad default grants. IAM login is added only for verified role assignments.
resource "google_sql_user" "runtime" {
  for_each       = var.provisioned_database_roles
  project        = local.project
  instance       = google_sql_database.domain[each.key].instance
  type           = "CLOUD_IAM_SERVICE_ACCOUNT"
  name           = trimsuffix(google_service_account.runtime["mum/${each.key}"].email, ".gserviceaccount.com")
  database_roles = ["app_${google_sql_database.domain[each.key].name}"]
}

resource "google_project_iam_member" "sql" {
  for_each = {
    for item in setproduct(var.provisioned_database_roles, ["cloudsql.client", "cloudsql.instanceUser"]) :
    "${item[0]}/${item[1]}" => { service = item[0], role = item[1] }
  }
  project = local.project
  role    = "roles/${each.value.role}"
  member  = "serviceAccount:${google_service_account.runtime["mum/${each.value.service}"].email}"
  condition {
    title      = "own-instance"
    expression = "resource.name == 'projects/${local.project}/instances/${google_sql_database.domain[each.value.service].instance}'"
  }
  depends_on = [google_sql_user.runtime]
}

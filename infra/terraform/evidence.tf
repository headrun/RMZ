locals {
  streams = {
    security = {
      days   = 180
      filter = "log_id(\"rmz-security\") OR log_id(\"cloudaudit.googleapis.com/policy\")"
    }
    audit = {
      days   = 365
      filter = "log_id(\"rmz-audit\") OR log_id(\"cloudaudit.googleapis.com/activity\") OR log_id(\"cloudaudit.googleapis.com/data_access\") OR (log_id(\"cloudsql.googleapis.com/postgres.log\") AND textPayload:\"AUDIT:\")"
    }
  }
}

resource "google_logging_project_bucket_config" "evidence" {
  provider        = google.security
  for_each        = local.streams
  project         = var.deployment.security
  bucket_id       = "rmz-${var.deployment.environment}-${each.key}"
  location        = local.active
  retention_days  = each.value.days
  locked          = var.lock_reviewed_logs
  deletion_policy = "PREVENT"
}

resource "google_logging_project_sink" "evidence" {
  for_each               = local.streams
  project                = local.project
  name                   = "rmz-${each.key}"
  filter                 = each.value.filter
  unique_writer_identity = true
  destination            = "logging.googleapis.com/projects/${var.deployment.security}/locations/${local.active}/buckets/${google_logging_project_bucket_config.evidence[each.key].bucket_id}"
}

# The Logs Router can share a single service identity across project sinks.
resource "google_project_iam_member" "log_delivery" {
  provider = google.security
  for_each = local.streams
  project  = var.deployment.security
  role     = "roles/logging.bucketWriter"
  member   = google_logging_project_sink.evidence[each.key].writer_identity
  condition {
    title      = "write-${each.key}-${var.deployment.environment}"
    expression = "resource.name == 'projects/${var.deployment.security}/locations/${local.active}/buckets/${google_logging_project_bucket_config.evidence[each.key].bucket_id}'"
  }
}

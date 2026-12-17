locals {
  pubsub_agent   = "serviceAccount:service-${var.deployment.workload_number}@gcp-sa-pubsub.iam.gserviceaccount.com"
  destinations   = toset(["bigquery", "rmz"])
  replay_seconds = "${local.matrix.analytics.sourceReplayDays * 86400}s"
}

# Preserve opaque raw data plus subscription metadata. A governed downstream
# view must decode the event envelope and deduplicate by its business event ID.
resource "google_bigquery_dataset" "raw" {
  project         = local.project
  dataset_id      = "rmz_raw"
  location        = local.active
  labels          = local.labels
  deletion_policy = "PREVENT"
  # Replace broad project-level default dataset entries with an owner
  # administered separately from the reader and DLQ operator identities.
  access {
    role          = "OWNER"
    user_by_email = google_service_account.analytics["raw-custodian"].email
  }
}

resource "google_bigquery_table" "events" {
  project                  = local.project
  dataset_id               = google_bigquery_dataset.raw.dataset_id
  table_id                 = "events"
  labels                   = local.labels
  deletion_protection      = true
  require_partition_filter = true
  time_partitioning {
    type          = "DAY"
    expiration_ms = var.analytics_retention_days * 86400000
  }
  schema = jsonencode([
    for name, field_type in {
      data              = "BYTES"
      subscription_name = "STRING"
      message_id        = "STRING"
      publish_time      = "TIMESTAMP"
      attributes        = "STRING"
    } : { name = name, type = field_type, mode = "NULLABLE" }
  ])
}

resource "google_project_iam_custom_role" "append" {
  project     = local.project
  role_id     = "rmzPubSubTableWriter"
  title       = "RMZ Pub/Sub raw table writer"
  permissions = ["bigquery.tables.get", "bigquery.tables.updateData"]
}

resource "google_bigquery_table_iam_member" "append" {
  project    = local.project
  dataset_id = google_bigquery_table.events.dataset_id
  table_id   = google_bigquery_table.events.table_id
  role       = google_project_iam_custom_role.append.name
  member     = local.pubsub_agent
}

resource "google_pubsub_topic" "events" {
  project                    = local.project
  name                       = "rmz-analytics"
  labels                     = local.labels
  message_retention_duration = local.replay_seconds
  message_storage_policy {
    allowed_persistence_regions = values(local.regions)
    enforce_in_transit          = true
  }
}

resource "google_pubsub_topic_iam_member" "publisher" {
  for_each = setunion(toset(keys(local.services)), [local.matrix.gateway])
  project  = local.project
  topic    = google_pubsub_topic.events.name
  role     = "roles/pubsub.publisher"
  member   = "serviceAccount:${google_service_account.runtime["mum/${each.key}"].email}"
}

resource "google_pubsub_topic" "dead_letters" {
  for_each = local.destinations
  project  = local.project
  name     = "rmz-analytics-${each.key}-dlq"
  labels   = local.labels
  message_storage_policy {
    allowed_persistence_regions = values(local.regions)
    enforce_in_transit          = true
  }
}

resource "google_pubsub_topic_iam_member" "forward" {
  for_each = local.destinations
  project  = local.project
  topic    = google_pubsub_topic.dead_letters[each.key].name
  role     = "roles/pubsub.publisher"
  member   = local.pubsub_agent
}

resource "google_pubsub_subscription" "triage" {
  for_each                   = local.destinations
  project                    = local.project
  name                       = "rmz-analytics-${each.key}-triage"
  topic                      = google_pubsub_topic.dead_letters[each.key].id
  labels                     = local.labels
  message_retention_duration = local.replay_seconds
  expiration_policy { ttl = "" }
}

resource "google_pubsub_subscription" "sink" {
  for_each                   = local.destinations
  project                    = local.project
  name                       = "rmz-analytics-${each.key}"
  topic                      = google_pubsub_topic.events.id
  labels                     = local.labels
  message_retention_duration = local.replay_seconds
  expiration_policy { ttl = "" }
  dynamic "bigquery_config" {
    for_each = each.key == "bigquery" ? [true] : []
    content {
      table               = "${local.project}.${google_bigquery_table.events.dataset_id}.${google_bigquery_table.events.table_id}"
      write_metadata      = true
      drop_unknown_fields = false
    }
  }
  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.dead_letters[each.key].id
    max_delivery_attempts = 10
  }
  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }
  depends_on = [google_bigquery_table_iam_member.append, google_pubsub_topic_iam_member.forward, google_pubsub_subscription.triage]
}

resource "google_pubsub_subscription_iam_member" "forward" {
  for_each     = local.destinations
  project      = local.project
  subscription = google_pubsub_subscription.sink[each.key].name
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_agent
}

resource "google_service_account" "analytics" {
  for_each   = toset(["rmz-consumer", "dlq-triage", "raw-custodian"])
  project    = local.project
  account_id = each.key
}

resource "google_pubsub_subscription_iam_member" "consumer" {
  project      = local.project
  subscription = google_pubsub_subscription.sink["rmz"].name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.analytics["rmz-consumer"].email}"
}

resource "google_pubsub_subscription_iam_member" "triage" {
  for_each     = local.destinations
  project      = local.project
  subscription = google_pubsub_subscription.triage[each.key].name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.analytics["dlq-triage"].email}"
}

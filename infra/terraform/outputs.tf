output "ingress_url_map" {
  description = "Mumbai-only application backend map for a separately reviewed, authenticated HTTPS frontend."
  value       = google_compute_url_map.ingress.id
}

output "database_ownership" {
  description = "Inventory for migration and restore reconciliation. Deliberately excludes connection strings and credentials."
  value = {
    for name, db in google_sql_database.domain : name => {
      database         = db.name
      instance         = db.instance
      role             = "app_${db.name}"
      login_configured = contains(var.provisioned_database_roles, name)
    }
  }
}

output "protection" {
  description = "Expected association identifiers, not evidence that backup jobs completed."
  value = {
    for id, association in google_backup_dr_backup_plan_association.writer : id => {
      association = association.id
      primary     = google_sql_database_instance.writer[id].name
      replica     = google_sql_database_instance.replica[id].name
    }
  }
}

output "analytics_subscriptions" {
  description = "Distinct read and triage destinations for lag monitoring and targeted recovery."
  value = {
    for id, sink in google_pubsub_subscription.sink : id => {
      subscription = sink.id
      triage       = google_pubsub_subscription.triage[id].id
    }
  }
}

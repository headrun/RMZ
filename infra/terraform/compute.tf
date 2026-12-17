locals {
  revisions = {
    for pair in setproduct(keys(local.regions), local.workloads) :
    "${pair[0]}/${pair[1]}" => {
      code     = pair[0]
      location = local.regions[pair[0]]
      name     = pair[1]
      active   = pair[0] == "mum"
      ingress  = pair[0] == "mum" && contains(local.entrypoints, pair[1])
      warm     = contains(pair[0] == "mum" ? local.matrix.normal.active.warm : local.matrix.normal.standby.warm, pair[1])
    }
  }
}

resource "google_service_account" "runtime" {
  for_each     = local.revisions
  project      = local.project
  account_id   = "run-${each.value.code}-${each.value.name}"
  display_name = "${each.value.location} ${each.value.name} runtime"
}

resource "google_cloud_run_v2_service" "app" {
  for_each             = local.revisions
  project              = local.project
  name                 = each.value.name
  location             = each.value.location
  labels               = merge(local.labels, { workload = each.value.name })
  ingress              = each.value.ingress ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_INTERNAL_ONLY"
  default_uri_disabled = each.value.ingress || !each.value.active
  invoker_iam_disabled = false
  deletion_protection  = true

  template {
    service_account       = google_service_account.runtime[each.key].email
    execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
    scaling {
      min_instance_count = each.value.warm ? 1 : 0
      max_instance_count = var.release[each.value.name].max_instances
    }
    vpc_access {
      # Keep internal Run calls on the VPC path. Only Mumbai has a NAT route.
      egress = "ALL_TRAFFIC"
      network_interfaces {
        network    = google_compute_network.private.name
        subnetwork = google_compute_subnetwork.run[each.value.code].name
        tags       = [each.value.active ? "rmz-active" : "rmz-standby"]
      }
    }
    containers {
      image = var.release[each.value.name].image
      dynamic "env" {
        for_each = merge({
          RMZ_DEPLOYMENT_MODE     = each.value.active ? "active" : "standby"
          RMZ_EXPECTED_GENERATION = each.value.active ? tostring(var.authority_generation) : "0"
          RMZ_SQL_POOL_LIMIT      = each.value.active ? tostring(var.release[each.value.name].pool_per_instance) : "0"
          RMZ_REDIS_MODE          = each.value.active ? "hints-only" : "bypass"
          }, each.value.active && contains(var.provisioned_database_roles, each.value.name) ? {
          RMZ_DATABASE   = google_sql_database.domain[each.value.name].name
          RMZ_SQL_WRITER = google_sql_database_instance.writer[local.services[each.value.name].primary].connection_name
        } : {})
        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }

  # Per-service revision split only. Regional admission is enforced by the
  # Mumbai-only backend list, ingress controls and IAM, never a revision weight.
  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }
  depends_on = [google_compute_firewall.standby, google_project_iam_member.sql]
}

resource "google_cloud_run_v2_service_iam_member" "gateway" {
  for_each = local.services
  project  = local.project
  location = local.active
  name     = google_cloud_run_v2_service.app["mum/${each.key}"].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime["mum/${local.matrix.gateway}"].email}"
}

resource "google_cloud_run_v2_service_iam_member" "verification" {
  for_each = setsubtract(toset(keys(local.services)), ["identity-and-tenancy"])
  project  = local.project
  location = local.active
  name     = google_cloud_run_v2_service.app["mum/identity-and-tenancy"].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime["mum/${each.key}"].email}"
}

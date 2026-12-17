# Regional serverless NEGs stay separate. No standby NEG is attached to a
# public route. The frontend, certificates and authorised invoker are external.
resource "google_compute_region_network_endpoint_group" "ingress" {
  for_each              = local.entrypoints
  project               = local.project
  name                  = "rmz-${each.key}-mum"
  region                = local.active
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.app["mum/${each.key}"].name
  }
}

resource "google_compute_backend_service" "ingress" {
  for_each              = local.entrypoints
  project               = local.project
  name                  = "rmz-${each.key}"
  protocol              = "HTTP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  enable_cdn            = false
  security_policy       = "projects/${local.project}/global/securityPolicies/${var.edge.armor_policy_name}"
  backend {
    group = google_compute_region_network_endpoint_group.ingress[each.key].id
  }
}

resource "google_compute_url_map" "ingress" {
  project         = local.project
  name            = "rmz-applications"
  default_service = google_compute_backend_service.ingress[local.matrix.gateway].id

  dynamic "host_rule" {
    for_each = var.edge.web_hosts
    content {
      hosts        = [host_rule.value]
      path_matcher = host_rule.key
    }
  }
  dynamic "path_matcher" {
    for_each = var.edge.web_hosts
    content {
      name            = path_matcher.key
      default_service = google_compute_backend_service.ingress[path_matcher.key].id
      path_rule {
        paths   = ["/api", "/api/*"]
        service = google_compute_backend_service.ingress[local.matrix.gateway].id
      }
    }
  }
}

resource "google_compute_network" "private" {
  project                 = local.project
  name                    = "rmz-services"
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"
}

resource "google_compute_subnetwork" "run" {
  for_each                 = local.regions
  project                  = local.project
  name                     = "rmz-run-${each.key}"
  network                  = google_compute_network.private.id
  region                   = each.value
  ip_cidr_range            = each.key == "mum" ? "10.40.0.0/20" : "10.41.0.0/20"
  private_ip_google_access = true
}

resource "google_compute_global_address" "services" {
  project       = local.project
  name          = "rmz-private-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  address       = "10.42.0.0"
  network       = google_compute_network.private.id
}

resource "google_service_networking_connection" "services" {
  network                 = google_compute_network.private.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.services.name]
}

# Delhi uses ALL_TRAFFIC. Even a misconfigured standby image must not dispatch.
resource "google_compute_firewall" "standby" {
  project            = local.project
  name               = "rmz-fence-standby"
  network            = google_compute_network.private.id
  direction          = "EGRESS"
  priority           = 0
  target_tags        = ["rmz-standby"]
  destination_ranges = ["0.0.0.0/0"]
  deny { protocol = "all" }
}

resource "google_redis_instance" "hints" {
  project                 = local.project
  name                    = "rmz-hints"
  region                  = local.active
  tier                    = "STANDARD_HA"
  memory_size_gb          = 2
  connect_mode            = "PRIVATE_SERVICE_ACCESS"
  authorized_network      = google_compute_network.private.id
  auth_enabled            = true
  transit_encryption_mode = "SERVER_AUTHENTICATION"
  deletion_protection     = true
  labels                  = local.labels
  depends_on              = [google_service_networking_connection.services]
}

resource "google_compute_router" "egress" {
  project = local.project
  name    = "rmz-mum-egress"
  network = google_compute_network.private.id
  region  = local.active
}

# Scope NAT to the active subnet only. Keep partner-specific egress approval,
# destination controls and any fixed public address with the reviewed adapters.
resource "google_compute_router_nat" "egress" {
  project                            = local.project
  name                               = "rmz-mum-egress"
  region                             = local.active
  router                             = google_compute_router.egress.name
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"
  subnetwork {
    name                    = google_compute_subnetwork.run["mum"].id
    source_ip_ranges_to_nat = ["PRIMARY_IP_RANGE"]
  }
}

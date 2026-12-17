terraform {
  required_version = ">= 1.9.0, < 2.0.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
  }
}

# Provider clients receive short-lived impersonation only from an authorised caller.
# Unit tests replace all three with independent mock providers.
provider "google" {
  project                     = var.deployment.workload
  impersonate_service_account = var.deployment.deployers.workload
}

provider "google" {
  alias                       = "recovery"
  project                     = var.deployment.recovery
  impersonate_service_account = var.deployment.deployers.recovery
}

provider "google" {
  alias                       = "security"
  project                     = var.deployment.security
  impersonate_service_account = var.deployment.deployers.security
}

locals {
  matrix      = jsondecode(file("${path.module}/../../specs/platform/platform.json"))
  project     = var.deployment.workload
  active      = "asia-south1"
  standby     = "asia-south2"
  regions     = { mum = local.active, del = local.standby }
  primaries   = toset(local.matrix.sql.primaries)
  services    = { for entry in local.matrix.services : entry.name => entry }
  entrypoints = toset(concat([local.matrix.gateway], local.matrix.web))
  workloads   = setunion(local.entrypoints, toset(keys(local.services)))
  labels      = { environment = var.deployment.environment, owner = "platform" }
}

variable "deployment" {
  description = "One authorised environment. The three projects and their deployers belong to separate RMZ administrative boundaries."
  nullable    = false
  type = object({
    environment     = string
    workload        = string
    workload_number = string
    recovery        = string
    security        = string
    deployers       = object({ workload = string, recovery = string, security = string })
  })

  validation {
    condition = (
      contains(["prod", "nonprod"], var.deployment.environment) &&
      length(distinct([var.deployment.workload, var.deployment.recovery, var.deployment.security])) == 3 &&
      can(regex("^[1-9][0-9]{5,19}$", var.deployment.workload_number)) &&
      alltrue([for role in ["workload", "recovery", "security"] :
        can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.deployment[role])) &&
        var.deployment[role] != "rmz-campus-dev" &&
        (!contains(["rmz-campus-prod", "rmz-campus-nonprod"], var.deployment[role]) ||
        (role == "workload" && var.deployment[role] == "rmz-campus-${var.deployment.environment}")) &&
        can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]@[^@]+$", var.deployment.deployers[role])) &&
        endswith(var.deployment.deployers[role], "@${var.deployment[role]}.iam.gserviceaccount.com")
      ])
    )
    error_message = "Require distinct workload, recovery and security projects with project-local deployer identities. Reject development and mismatched RMZ environment projects."
  }
}

variable "release" {
  description = "Reviewed Artifact Registry digests and capacity per workload. Use zero SQL connections for gateway and web."
  nullable    = false
  type = map(object({
    image             = string
    max_instances     = number
    pool_per_instance = number
  }))
  validation {
    condition = (
      toset(keys(var.release)) == local.workloads &&
      alltrue([for name, spec in var.release :
        can(regex("^asia-south[12]-docker[.]pkg[.]dev/${var.deployment.workload}/[a-z0-9_-]+/${name}@sha256:[a-f0-9]{64}$", spec.image)) &&
        spec.max_instances >= 1 && floor(spec.max_instances) == spec.max_instances &&
        floor(spec.pool_per_instance) == spec.pool_per_instance &&
        (contains(keys(local.services), name) ? spec.pool_per_instance >= 1 : spec.pool_per_instance == 0)
      ])
    )
    error_message = "Provide exactly one immutable local project image, integer limit and applicable pool size per W22 workload."
  }
}

variable "sql_limits" {
  description = "Measured primary ceilings. Reserve includes administration, failover, grant checks and financial work. Account for two overlapping revisions."
  nullable    = false
  type        = map(object({ ceiling = number, reserve = number, jobs = number }))
  validation {
    condition = (
      toset(keys(var.sql_limits)) == local.primaries &&
      alltrue([for id, limit in var.sql_limits :
        limit.reserve > 0 && limit.jobs >= 0 &&
        alltrue([for n in limit : floor(n) == n]) &&
        limit.ceiling >= limit.jobs + limit.reserve + sum(concat([0], [for name, service in local.services :
          2 * try(var.release[name].max_instances * var.release[name].pool_per_instance, 0)
          if service.primary == id
        ]))
      ])
    )
    error_message = "Each primary must fit both revisions, worker pools and strictly positive protected capacity."
  }
}

variable "authority_generation" {
  type        = number
  description = "Expected positive generation from the independent fencing authority. This input cannot elect a writer."
  nullable    = false
  validation {
    condition     = var.authority_generation >= 1 && floor(var.authority_generation) == var.authority_generation
    error_message = "Use a positive, integral lease generation."
  }
}

variable "edge" {
  type        = object({ armor_policy_name = string, web_hosts = map(string) })
  description = "Existing workload-project Cloud Armor policy and one approved hostname per Next.js site."
  nullable    = false
  validation {
    condition = (
      can(regex("^[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.edge.armor_policy_name)) &&
      toset(keys(var.edge.web_hosts)) == toset(local.matrix.web) &&
      length(distinct(values(var.edge.web_hosts))) == length(local.matrix.web) &&
      alltrue([for host in values(var.edge.web_hosts) : can(regex("^([a-z0-9][a-z0-9-]*[.])+[a-z]{2,}$", host))])
    )
    error_message = "Supply a named policy and unique explicit hosts for all four W22 sites."
  }
}

variable "provisioned_database_roles" {
  type        = set(string)
  description = "Service keys whose restricted app_<database> role and PUBLIC revocations already exist. Empty during bootstrap."
  default     = []
  nullable    = false
  validation {
    condition     = length(setsubtract(var.provisioned_database_roles, toset(keys(local.services)))) == 0
    error_message = "Database grants are restricted to the thirteen owners."
  }
}

variable "analytics_retention_days" {
  type        = number
  description = "Privacy-approved raw partition lifetime for this deployment. No indefinite default."
  nullable    = false
  validation {
    condition     = var.analytics_retention_days >= 1 && floor(var.analytics_retention_days) == var.analytics_retention_days
    error_message = "Raw partitions require a positive lifetime in whole days."
  }
}

variable "lock_reviewed_logs" {
  description = "Set only after RMZ confirms regional placement, redaction and retention. Locking is irreversible."
  type        = bool
  default     = false
  nullable    = false
}

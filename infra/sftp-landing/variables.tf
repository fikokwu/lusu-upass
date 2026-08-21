variable "project_id" {
  description = "GCP project hosting the landing zone."
  type        = string
}

variable "region" {
  description = "Region for the landing bucket. Keep student data in Canada."
  type        = string
  default     = "northamerica-northeast1" # Montréal
}

variable "zone" {
  description = "Zone for the SFTP VM."
  type        = string
  default     = "northamerica-northeast1-a"
}

variable "bucket_name" {
  description = "Globally unique name for the landing bucket."
  type        = string
}

variable "machine_type" {
  description = <<-EOT
    The VM only accepts a handful of small CSVs a week, so it is sized for
    availability rather than throughput. e2-micro has 1 GB of RAM, which is
    ample for sshd plus one gcsfuse process per registrar account.
  EOT
  type        = string
  default     = "e2-micro"
}

variable "sftp_users" {
  description = <<-EOT
    Accounts permitted to drop files, and the SSH public keys that authenticate
    them. Each user is chrooted to /srv/sftp/<user> and sees exactly one
    writable directory, backed by the <user>/ prefix of the landing bucket — so
    the registrar and the card office cannot read each other's uploads.

    Password authentication is disabled entirely, so a user with no key here
    simply cannot connect.
  EOT
  type = map(object({
    public_keys = list(string)
  }))

  validation {
    condition     = alltrue([for u, c in var.sftp_users : length(c.public_keys) > 0])
    error_message = "Every SFTP user needs at least one public key; passwords are disabled."
  }

  validation {
    condition     = alltrue([for u, c in var.sftp_users : can(regex("^[a-z_][a-z0-9_-]{0,30}$", u))])
    error_message = "User names must be valid Linux user names — they become chroot paths and bucket prefixes."
  }
}

variable "allowed_source_ranges" {
  description = <<-EOT
    CIDR ranges permitted to reach port 22. This is the primary control on an
    internet-facing SSH service holding student records, so scope it to the
    registrar's and card office's known egress addresses rather than leaving it
    open. 0.0.0.0/0 is rejected below on purpose.
  EOT
  type = list(string)

  validation {
    condition     = !contains(var.allowed_source_ranges, "0.0.0.0/0")
    error_message = "Refusing to expose SFTP to the whole internet. List the specific egress ranges that need to upload."
  }
}

variable "noncurrent_version_days" {
  description = <<-EOT
    How long a superseded or deleted object stays recoverable. Uploaders hold
    storage.objectAdmin on the bucket (SFTP clients rename and delete during a
    normal upload), so versioning is what makes an accidental deletion an
    inconvenience rather than a lost week of registrar data.
  EOT
  type    = number
  default = 90
}

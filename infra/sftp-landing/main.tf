/**
 * Inbound SFTP landing zone.
 *
 * Google Cloud has no managed SFTP service. Cloud Storage does not speak the
 * protocol and Storage Transfer Service cannot read it, so an inbound leg —
 * where the registrar and the card office connect IN and upload — requires a
 * server we run. (Azure Blob Storage does have native SFTP, which is very
 * likely how the legacy pipeline handled this; there is no drop-in equivalent
 * here, and that gap is the reason this directory exists.)
 *
 * The shape is deliberately small: one hardened VM whose only job is to accept
 * files and put them in a bucket, and a Pub/Sub notification that wakes the
 * parser. No application logic runs on the VM, so a compromise of it exposes
 * uploads and nothing else — it holds no credentials for the master
 * spreadsheet and cannot reach Thunder Bay Transit.
 */

terraform {
  required_version = ">= 1.5"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}

data "google_storage_project_service_account" "gcs" {}

# --- Landing bucket --------------------------------------------------------

resource "google_storage_bucket" "landing" {
  name     = var.bucket_name
  location = var.region

  # Student records. Nothing here is ever served publicly, and the ACL path is
  # closed off entirely rather than left to per-object correctness.
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning { enabled = true }

  lifecycle_rule {
    condition { days_since_noncurrent_time = var.noncurrent_version_days }
    action { type = "Delete" }
  }
}

# gcsfuse mounts a per-user prefix with --only-dir. An empty prefix does not
# exist as far as GCS is concerned, so seed a placeholder to mount against.
resource "google_storage_bucket_object" "user_prefix" {
  for_each = var.sftp_users

  bucket  = google_storage_bucket.landing.name
  name    = "${each.key}/.keep"
  content = "Placeholder so the ${each.key}/ prefix exists for gcsfuse --only-dir.\n"
}

# --- Identity --------------------------------------------------------------

resource "google_service_account" "sftp" {
  account_id   = "upass-sftp-landing"
  display_name = "U-Pass inbound SFTP landing VM"
  description  = "Writes uploaded files to the landing bucket. Deliberately holds no other permission."
}

# Scoped to this bucket, never granted at the project level: the VM must not be
# able to read any other bucket in the project.
resource "google_storage_bucket_iam_member" "sftp_objects" {
  bucket = google_storage_bucket.landing.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.sftp.email}"
}

resource "google_project_iam_member" "sftp_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.sftp.email}"
}

resource "google_project_iam_member" "sftp_metrics" {
  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.sftp.email}"
}

# --- Parser trigger --------------------------------------------------------

resource "google_pubsub_topic" "uploads" {
  name = "upass-landing-uploads"
}

resource "google_pubsub_topic_iam_member" "gcs_publisher" {
  topic  = google_pubsub_topic.uploads.name
  role   = "roles/pubsub.publisher"
  member = "serviceAccount:${data.google_storage_project_service_account.gcs.email_address}"
}

resource "google_storage_notification" "uploads" {
  bucket = google_storage_bucket.landing.name
  topic  = google_pubsub_topic.uploads.id

  payload_format = "JSON_API_V1"

  # OBJECT_FINALIZE only. gcsfuse buffers a write locally and creates the
  # object once, on close, so a finalize event means the upload completed —
  # the parser never sees a half-written file. Metadata and delete events would
  # only produce spurious parser runs.
  event_types = ["OBJECT_FINALIZE"]

  depends_on = [google_pubsub_topic_iam_member.gcs_publisher]
}

# --- Network ---------------------------------------------------------------

resource "google_compute_firewall" "sftp_ingress" {
  name    = "upass-sftp-landing-allow-ssh"
  network = "default"

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = var.allowed_source_ranges
  target_tags   = ["upass-sftp-landing"]

  description = "SFTP uploads from the registrar and card office. Scoped by source range; see variables.tf."
}

# --- The VM ----------------------------------------------------------------

resource "google_compute_instance" "sftp" {
  name         = "upass-sftp-landing"
  machine_type = var.machine_type
  zone         = var.zone
  tags         = ["upass-sftp-landing"]

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 20
      type  = "pd-balanced"
    }
  }

  network_interface {
    network = "default"
    # A static address, because the uploaders configure it once in their client
    # and an ephemeral IP would silently break them at the next stop/start.
    access_config {
      nat_ip = google_compute_address.sftp.address
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email  = google_service_account.sftp.email
    scopes = ["cloud-platform"]
  }

  metadata = {
    # Registrar accounts are local Linux users authenticated by the keys below;
    # OS Login governs staff administrative access and is left on.
    sftp-users     = jsonencode({ for u, c in var.sftp_users : u => c.public_keys })
    landing-bucket = google_storage_bucket.landing.name
    startup-script = file("${path.module}/startup.sh")
  }

  allow_stopping_for_update = true

  depends_on = [google_storage_bucket_object.user_prefix]
}

resource "google_compute_address" "sftp" {
  name   = "upass-sftp-landing"
  region = var.region
}

output "sftp_host" {
  description = "Address the registrar and card office connect to."
  value       = google_compute_address.sftp.address
}

output "landing_bucket" {
  description = "Bucket uploads land in, one prefix per user."
  value       = google_storage_bucket.landing.name
}

output "uploads_topic" {
  description = "Pub/Sub topic the Cloud Run parser subscribes to."
  value       = google_pubsub_topic.uploads.id
}

output "host_key_fingerprint_command" {
  description = "Run this and give the fingerprint to the uploaders out of band, so their first connection can be verified rather than blindly trusted."
  value       = "gcloud compute ssh upass-sftp-landing --zone ${var.zone} --command 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'"
}

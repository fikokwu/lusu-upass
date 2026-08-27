# Inbound SFTP landing zone

Where the **registrar** drops files. Uploads land in a GCS bucket, which
publishes to Pub/Sub.

```
registrar ──sftp──▶ VM (chroot + gcsfuse) ──▶ gs://<bucket>/<user>/ ──▶ Pub/Sub
```

**The card office does not use this leg.** It sends its badge CSV by email, and
`src/Inbox.gs` reads it directly from Gmail on a trigger — which is why the
Cloud Run parser this topic was built to wake does not exist. The topic and
notification are still created, and nothing subscribes to them today. Leave
them: the registrar leg will need a parser when its ingest moves off the
weekly-tab workbook, and that is what they are for.

If the registrar ever moves to email as well, this whole directory can be
destroyed and the ~CAD $10/month with it.

## Why there is a VM here at all

**Google Cloud has no managed SFTP service.** Cloud Storage does not speak the
protocol, and Storage Transfer Service cannot read it either. Any leg where
someone connects *in* to us needs a server we run.

Azure Blob Storage *does* have native SFTP, which is almost certainly how the
legacy pipeline handled this. There is no equivalent to migrate onto, so this
VM is the cost of finishing the Azure decommission. If that cost is ever judged
too high, the honest alternatives are a managed third party (Couchdrop,
Files.com — student data transits a vendor, so it needs a privacy review) or
keeping just this one endpoint on Azure.

The outbound leg is not our problem at all: the existing Azure job still sends
the allowlist to Transit and this project does not touch it.

## What the VM can and cannot do

Its only job is to accept files and put them in a bucket. It holds no
credential for `UPass_Master_list` and cannot reach Thunder Bay Transit, so a
compromise exposes uploads and stops there.

- Key authentication only — `PasswordAuthentication no`, and every account is
  `usermod --lock`ed, so there is no password to brute force.
- Each user is chrooted to `/srv/sftp/<user>`, which is root-owned and
  unwritable by them. The only writable thing in the jail is the bucket mount.
- `ForceCommand internal-sftp` — the SFTP server runs in-process, so the jail
  contains no shell, no libraries and nothing to execute. Forwarding, tunnels
  and PTYs are all off.
- `--only-dir <user>` on the mount means one uploader cannot read another's,
  though they land in one bucket.
- Port 22 is reachable only from `allowed_source_ranges`. The config **rejects
  `0.0.0.0/0`** — if a connection fails, get the real egress range from TSC
  rather than widening this.
- The service account holds `storage.objectAdmin` on this one bucket and
  nothing at the project level.

## Deploy

```bash
cp terraform.tfvars.example terraform.tfvars   # then edit it
terraform init
terraform apply
```

Then publish the host key fingerprint to the uploaders **out of band**, so
their first connection is verified rather than blindly trusted:

```bash
terraform output -raw host_key_fingerprint_command | bash
```

## Add or remove an uploader

Edit `sftp_users` in `terraform.tfvars`, then `terraform apply` and reboot the
VM (or re-run the startup script) to pick it up.

Removal is real: the startup script locks any account in the `sftponly` group
that is no longer listed, deletes its `authorized_keys`, and stops its mount.
The account itself is kept so past uploads stay attributable.

## Verify

```bash
sftp -i ~/.ssh/registrar_ed25519 registrar@$(terraform output -raw sftp_host)
> put test.csv
> ls                      # visible under upload/
> quit

gcloud storage ls gs://$(terraform output -raw landing_bucket)/registrar/
```

A successful `put` should produce exactly one `OBJECT_FINALIZE` message on the
uploads topic.

## Things that will bite you

**gcsfuse is not a POSIX filesystem.** A rename is a copy followed by a delete,
so clients configured to upload to `name.tmp` and rename on completion pay for
the file twice and generate two Pub/Sub events. Ask uploaders to write directly
to the final name.

**Uploads appear only on close.** gcsfuse buffers a write locally and creates
the object once, when the handle closes. This is why the notification filters
on `OBJECT_FINALIZE` alone — the parser never sees a half-written file. An
aborted transfer leaves nothing behind rather than a truncated object.

**Uploaders can delete.** SFTP clients delete and rename during normal
operation, so they hold `objectAdmin`. Bucket versioning is what makes that
survivable: a deleted object is recoverable for `noncurrent_version_days` (90
by default). Do not turn versioning off to save storage.

**The IP is static on purpose.** Uploaders configure it once in their client;
an ephemeral address would break them silently at the next stop/start.

**A bad sshd config locks out administrators too.** The startup script runs
`sshd -t` and reverts its drop-in rather than restarting on a config it cannot
validate. Keep that behaviour if you edit it.

**`Match all` at the end of the drop-in is load-bearing.** A `Match` block at
the end of an included file stays in effect for the rest of the parent config,
which would apply the SFTP jail to administrative logins as well.

## Cost

Roughly CAD $10/month: an e2-micro (~$7), a static IP (~$3), and negligible
storage and Pub/Sub for a few CSVs a week.

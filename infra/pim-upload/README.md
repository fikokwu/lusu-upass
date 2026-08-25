# pim-upload

The last hop: hands `LakeheadTransitCards.txt` to Thunder Bay Transit over SFTP.

Apps Script cannot speak SFTP — it has only `UrlFetchApp` — so `buildExport()`
POSTs the file body here and this service does the transfer. We connect **out**
to Transit, so there is no server to run: just a client, a pinned host key, and
a key in Secret Manager.

## What it refuses

Whatever lands at Transit becomes the allowlist at the next pull, so this
service is written to reject rather than to try:

- **Below `MIN_TOKENS` credentials** → 422. A near-empty file is a valid
  allowlist containing almost nobody. `Export.gs`'s circuit breaker is the
  primary guard; this one does not depend on the spreadsheet being right.
- **SHA-256 mismatch** → 400. The caller sends the digest it computed, so a
  body truncated by a proxy or a retry is caught instead of uploaded.
- **Host key mismatch** → connection refused. Without pinning, the client
  trusts whatever answers on port 22, and a hijacked DNS record would collect
  ten thousand student credentials while reporting success.

Uploads go to `<name>.part` and are renamed into place, because PIM pulls on
its own schedule and a pull landing mid-transfer would read a truncated file.

## Deploy

```bash
gcloud secrets create upass-pim-key --data-file=./pim_ed25519

gcloud run deploy pim-upload \
  --source . \
  --region northamerica-northeast1 \
  --no-allow-unauthenticated \
  --service-account upass-pim-upload@PROJECT.iam.gserviceaccount.com \
  --set-env-vars PIM_HOST=sftp.example.ca,PIM_USER=lakehead,PIM_REMOTE_DIR=/upload \
  --set-env-vars PIM_HOST_KEY_SHA256=BASE64_FINGERPRINT \
  --set-env-vars PIM_KEY_SECRET=projects/PROJECT/secrets/upass-pim-key/versions/latest \
  --set-env-vars MIN_TOKENS=100,DRY_RUN=true
```

`--no-allow-unauthenticated` is not optional. Grant `roles/run.invoker` only to
the Apps Script service account.

Get the fingerprint to pin **from Transit directly**, not from a first
connection — trusting whatever answers the first time is the attack this
defends against:

```bash
ssh-keyscan -t ed25519 sftp.example.ca | ssh-keygen -lf - -E sha256
```

## Cut over

Leave `DRY_RUN=true` until `compareWithLegacyExport_()` reports `identical`
against a real legacy file for a full week. In dry-run the service validates
everything and reports what it would send, but opens no SFTP connection.

## Still open

`EXPORT_LINE_ENDING`, `EXPORT_TRAILING_NEWLINE` and `EXPORT_SORT` in
`src/Config.gs` are inferred, not observed. Diff a real legacy output before
turning `DRY_RUN` off.

# hadrontool-google-drive — architecture

## v1 (shipped surface)

Stateful, internal-only capability tool on the `hadrontool-google-cal`
template. One request/reply plane:

```
hadron-server ──bearer──▶ POST /ops/<operation>     (drive contract)
hadron-server ──bearer──▶ /connections*             (OAuth handoff, identity)
```

- **Connections**: core's `/auth/google-drive/callback` forwards the OAuth
  code; this tool exchanges it (it alone holds the client secret), derives the
  account identity (ID-token claims, userinfo fallback), stores the
  AES-256-GCM-encrypted refresh token in its own DB, and returns the identity.
  Core keeps only the identity (an `ExchangeConnection` row,
  `provider: 'google-drive'`).
- **Operations**: `list-files`, `search-files`, `get-file`, `export-file`,
  `download-file`, `create-doc` — validated once by zod, executed through the
  shared `withConnection` lifecycle (load → decrypt → call → persist rotation
  → typed error mapping). `create-doc` is the only mutation and carries
  reservation-based idempotency.
- **Export honesty table**: Docs → markdown/text/html (Drive-native markdown
  export); Sheets → text (CSV); Slides → text; text-MIME files verbatim;
  binaries refused toward `download-file`. Unsupported pairs are typed
  `validation_error`s — never silent substitution. Byte ceilings answer
  `file_too_large`, never truncated content.

## Scope posture

`drive.readonly` (read ALL files — the ingestion decision, hadron-server#749)
is a **restricted** scope: the consent screen needs CASA verification for
production; in Testing status refresh tokens die after 7 days and the user cap
is 100. `drive.file` scopes the write side to files this app created — the
"create new docs, never edit existing" product boundary, enforced by Google.
Dedicated OAuth client; the login (#583), gmail (#580), and calendar clients
never gain these scopes.

## v2 sketch: sync plane (not built)

Full two-way sync / change tracking would follow the gmail watch archetype,
adapted to Drive:

- `changes.getStartPageToken` at subscribe time; a per-connection cursor row.
- Either polled `changes.list` (no public ingress — the webfetch /polls
  posture) or push via `changes.watch` channels (needs a domain-verified
  public HTTPS route + Traefik + channel renewal ≤ 24h).
- The gmail invariants apply verbatim: advance the cursor only when the whole
  delta was delivered; the tool→core forwarder throws on delivery failure; a
  re-watch never fast-forwards a live cursor.

Deliberately out of v1: no consumer exists yet, and skipping it keeps the
deployment internal-only.

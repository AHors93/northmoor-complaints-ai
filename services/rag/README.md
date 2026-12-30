# @northmoor/rag

Ingestion and permission-filtered hybrid search over the policy documents, plus the complaint cases.

- **Ingestion.** Policy PDFs are read with pdfjs and chunked by heading, keeping each document's id,
  title, version and access level. Every PDF needs a `<name>.json` file with its metadata beside it.
  A PDF with no text layer is refused (`PDF_NO_TEXT`): scanned PDFs need OCR, which isn't built.
  The complaints CSV is cleaned and deduplicated (the first row wins), and the reconciliation report
  records rows in, duplicates removed, labels mapped and unparseable dates.
- **Access.** Row-level security in Postgres decides what each user can read. The app connects as
  `northmoor_app` and signs the user's identity into each transaction. Postgres checks the signature,
  so even hand-written SQL through the app role can't claim another role or team. Handlers see their
  team's cases and the unrestricted documents. Team leads also see the restricted ones.
- **Search.** Vector and full-text search, merged with reciprocal rank fusion. Only the version of a
  document in force on the given date is searched. Results carry citations (doc id, title, version,
  section). If too few of the question's terms appear in the top results, or the best similarity is
  under the model's floor, the search returns `insufficient_evidence`.
- **Embeddings.** The domain depends on an `Embedder` interface. Tests, CI and local work use a
  deterministic hashing embedder. The Titan adapter is in `services/pii-proxy`, the only package
  allowed to call a model.

## Run it locally

```sh
pnpm db:up          # docker-compose Postgres with pgvector
pnpm gen            # the full seeded dataset, into data/generated
pnpm db:migrate     # migrations, the app role's login and the identity key
pnpm rag:ingest     # policies and cases; writes data/generated/reports/reconciliation.json
```

The app role's password and the identity signing key are generated into the gitignored `.local/`
folder on first use.

## Test it

```sh
pnpm vitest run services/rag   # unit tests, no database
pnpm test:integration          # against docker-compose Postgres; builds its own test database
pnpm eval:retrieval            # regenerates evals/retrieval/report.json
```

pdfjs prints warnings about `@napi-rs/canvas`, `DOMMatrix` and `Path2D` when it loads. Those are for
rendering, which isn't used here. The native canvas package is deliberately not installed.

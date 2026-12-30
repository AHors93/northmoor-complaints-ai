# ADR 0007: Permission-filtered retrieval

**Context.** Handlers must only see their team's cases and unrestricted documents, enforced at query
time. The done-when check includes SQL typed by hand through the app's database role. The plan says
to embed with Titan, but only `services/pii-proxy` may call a model.

**Decision.**

- **Signed identity.** Row-level security reads the user's identity from a transaction-local setting
  holding an HMAC-signed token. `app.current_identity()`, a `SECURITY DEFINER` function, checks the
  signature and expiry against a key in a schema the app role can't read. A forged, unsigned or
  expired token is an error, not an empty result.
- **Chunk visibility.** Chunk visibility follows document visibility through one policy.
- **Hybrid search.** Vector and full-text candidates are merged with reciprocal rank fusion (k = 60).
- **Current versions.** A query only sees the newest version in force on its date.
- **Abstention.** It needs at least 35% of the question's terms in one top result, and a similarity
  floor calibrated per embedding model.
- **Embeddings.** Embeddings go through an `Embedder` interface. The Titan adapter lives in
  `pii-proxy`. A deterministic hashing embedder serves tests, CI and the eval.

**Alternatives.**

- A plain `SET app.team`, which any app-role session could change.
- A database role per user, which Aurora's Data API and connection pooling make awkward.
- Filtering results in the application, which the project rules forbid.
- An exception to the model-access rule for embeddings.

**Consequences.**

- The app and the database share a signing key. Locally it lives in `.local/`; deployed, it belongs
  in Secrets Manager.
- A stolen token is valid for up to five minutes.
- Retrieval numbers from the hashing embedder measure shared vocabulary, so Titan needs its own
  calibration run before it is used.
- The coverage threshold was tuned on the eval's own four out-of-scope questions.
- Vector search is an exact scan, with no HNSW index: at this size it is fast, and it avoids the
  approximate index's variation between runs. Add HNSW when the corpus reaches thousands of chunks.
- Distances and text ranks are rounded to six places before ordering. pgvector's SIMD maths differs
  in the last bits between x86 (CI) and ARM, which reordered tied results in the eval.

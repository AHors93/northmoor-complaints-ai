# @northmoor/pii-proxy

Redact, call the model, restore. The only package allowed to call a model.

**Status:** the redaction proxy is Phase 5. For now this package holds the Titan Text Embeddings v2
adapter (`@northmoor/pii-proxy/titan-embedder`), so that the model-access rule holds.

The adapter does not redact yet. Use it only for policy documents and questions without customer
data, until Phase 5 puts it behind redaction.

```sh
pnpm vitest run services/pii-proxy   # uses a fake Bedrock client
```

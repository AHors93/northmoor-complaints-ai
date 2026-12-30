# @northmoor/evals

Golden datasets, eval runners and the CI gate.

## Retrieval (Phase 3)

`retrieval/questions.json` has 20 questions with the documents that answer them, and 4 that no policy
covers. `retrieval/report.json` holds recall@5 and abstention results from the local hashing embedder.

```sh
pnpm eval:retrieval      # rebuilds a fresh database and rewrites report.json
pnpm test:integration    # fails if report.json doesn't match a fresh run
```

The hashing embedder matches vocabulary, not meaning, so these numbers are a floor. With 15
documents, five results cover a third of the corpus, so recall@5 is an easy bar. The coverage
threshold was chosen on the same out-of-scope questions it is tested on. The Phase 6 golden set adds
held-out ones.

The rest of the eval suite comes in Phase 6.

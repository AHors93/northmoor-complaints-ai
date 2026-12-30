-- Documents, their chunks and the complaint cases.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE SCHEMA rag;

CREATE TABLE rag.documents (
  id             text NOT NULL,
  version        text NOT NULL,
  title          text NOT NULL,
  effective_date date NOT NULL,
  access_level   text NOT NULL CHECK (access_level IN ('all', 'team_lead')),
  PRIMARY KEY (id, version)
);

CREATE TABLE rag.chunks (
  doc_id          text    NOT NULL,
  version         text    NOT NULL,
  ordinal         integer NOT NULL CHECK (ordinal >= 0),
  section         text    NOT NULL,
  content         text    NOT NULL,
  -- Vectors from different models can't be compared, so searches filter on the model.
  embedding_model text    NOT NULL,
  embedding       vector(1024) NOT NULL,
  -- Headings weigh more than body text.
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', section), 'A') || setweight(to_tsvector('english', content), 'B')
  ) STORED,
  PRIMARY KEY (doc_id, version, ordinal),
  FOREIGN KEY (doc_id, version) REFERENCES rag.documents (id, version) ON DELETE CASCADE
);
CREATE INDEX chunks_tsv ON rag.chunks USING gin (tsv);
-- No vector index yet: an exact scan of a few hundred chunks is fast, and unlike HNSW it gives the
-- same answer every time. Add HNSW when the corpus reaches thousands of chunks, and rerun the eval.

-- Complaints from the export. Bodies and responses contain PII: never log them.
CREATE TABLE rag.cases (
  id              text PRIMARY KEY CHECK (id ~ '^NML-[0-9]{5}$'),
  account_number  text NOT NULL,
  team            text NOT NULL,
  received_on     date,
  category        text CHECK (category IN ('fees', 'arrears', 'mis_selling', 'service')),
  body            text NOT NULL,
  outcome         text CHECK (outcome IN ('upheld', 'not_upheld', 'partially_upheld')),
  redress_pence   integer CHECK (redress_pence >= 0),
  days_to_resolve integer CHECK (days_to_resolve >= 0),
  final_response  text,
  -- A case is either open, with no resolution, or closed with all of it.
  CHECK (
    (outcome IS NULL AND redress_pence IS NULL AND days_to_resolve IS NULL AND final_response IS NULL)
    OR (outcome IS NOT NULL AND redress_pence IS NOT NULL AND days_to_resolve IS NOT NULL AND final_response IS NOT NULL)
  )
);
CREATE INDEX cases_team ON rag.cases (team);

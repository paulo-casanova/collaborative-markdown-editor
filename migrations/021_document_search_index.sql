-- ==============================================================================
-- Migration 021: PostgreSQL Full-Text Search and Trigram Index for Documents
-- Collaborative Markdown Editor (CME)
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS document_search_index (
    document_id UUID PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    content TEXT NOT NULL DEFAULT '',
    tsv tsvector NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_search_tsv ON document_search_index USING GIN(tsv);
CREATE INDEX IF NOT EXISTS idx_doc_search_trgm ON document_search_index USING GIN(content gin_trgm_ops);

-- Pre-populate from existing latest revisions if any exist
INSERT INTO document_search_index (document_id, content, tsv)
SELECT DISTINCT ON (r.document_id)
    r.document_id,
    r.content,
    setweight(to_tsvector('english', COALESCE(d.title, '')), 'A') || setweight(to_tsvector('english', left(r.content, 500000)), 'B')
FROM document_revisions r
JOIN documents d ON d.id = r.document_id
ORDER BY r.document_id, r.revision_number DESC
ON CONFLICT (document_id) DO NOTHING;

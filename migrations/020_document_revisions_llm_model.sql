-- ==============================================================================
-- Migration 020: Optional LLM Model Attribution for Document Revisions
-- Collaborative Markdown Editor (CME)
-- Distinguishes human edits from LLM-generated revisions via an optional llm_model property.
-- ==============================================================================

ALTER TABLE document_revisions ADD COLUMN IF NOT EXISTS llm_model VARCHAR(128);

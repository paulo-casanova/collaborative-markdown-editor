-- ==============================================================================
-- Migration 019: Optional LLM Model Attribution for Comments and Suggestions
-- Collaborative Markdown Editor (CME)
-- Distinguishes human-generated comments/suggestions from LLM-generated entries
-- via an optional llm_model property.
-- ==============================================================================

ALTER TABLE comments ADD COLUMN IF NOT EXISTS llm_model VARCHAR(128);
ALTER TABLE suggestions ADD COLUMN IF NOT EXISTS llm_model VARCHAR(128);

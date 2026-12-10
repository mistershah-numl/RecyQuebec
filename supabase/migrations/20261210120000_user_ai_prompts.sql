-- Up to 5 AI prompts per user, one of them active (NULL = the built-in prompt).
-- Stored on user_settings, so the existing "own settings" row-level policy applies.
ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS ai_prompts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS active_ai_prompt_id text NULL;

ALTER TABLE public.user_settings
  DROP CONSTRAINT IF EXISTS user_settings_ai_prompts_max5;
ALTER TABLE public.user_settings
  ADD CONSTRAINT user_settings_ai_prompts_max5
  CHECK (jsonb_typeof(ai_prompts) = 'array' AND jsonb_array_length(ai_prompts) <= 5);


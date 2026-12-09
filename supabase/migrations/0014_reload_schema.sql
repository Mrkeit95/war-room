-- Force PostgREST to refresh its schema cache after 0013 added
-- cs_recruit_bot_state / cs_recruit_lead. Idempotent: safe to re-run.
notify pgrst, 'reload schema';

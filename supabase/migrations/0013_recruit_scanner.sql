-- Lead scanner for recruiter telegram groups.
-- A separate bot (KeitAssistantBot) runs long-poll getUpdates and alerts Keit.

create table if not exists cs_recruit_bot_state (
  id int primary key default 1,
  last_update_id bigint not null default 0,
  updated_at timestamptz not null default now()
);
insert into cs_recruit_bot_state (id) values (1) on conflict (id) do nothing;

create table if not exists cs_recruit_lead (
  id bigserial primary key,
  chat_id bigint not null,
  chat_title text,
  chat_username text,
  message_id bigint not null,
  from_user_id bigint not null,
  from_username text,
  from_name text,
  message_text text,
  matched text,
  posted_at timestamptz,
  alerted_at timestamptz not null default now(),
  unique (chat_id, message_id)
);
create index if not exists cs_recruit_lead_dedup_idx
  on cs_recruit_lead (chat_id, from_user_id, alerted_at desc);

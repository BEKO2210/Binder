-- A pass used to be final the moment the card left the screen. With a pool of
-- a few dozen people that is expensive: one slip of the thumb removed somebody
-- from the deck for good, and the only way back was a hand-edited row in
-- production.
--
-- undo_my_pass takes back the caller's own pass on one person, and only within
-- a short window after the server recorded it. A bind is never undone here: a
-- bind can already have created a match and told the other person, and taking
-- that back is unmatching, which has its own path. decisions.created_at is the
-- server's arrival time, so the window counts from when the pass reached the
-- server; a pass still waiting in the phone's offline queue never gets here —
-- the app drops it from the queue instead.
--
-- History is left as it happened. The ranking impression keeps the pass it saw
-- in that batch and the beta funnel keeps its decision_pass event: the pass was
-- made, and a later decision on the same person is recorded as its own event.
-- Rewriting either would change past numbers after the fact.

create or replace function public.undo_my_pass(p_target_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path to ''
as $$
declare
  uid uuid := auth.uid();
  removed_id uuid;
begin
  if uid is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if p_target_user_id is null or p_target_user_id = uid then
    raise exception 'Invalid undo target.' using errcode = '22023';
  end if;

  perform private.lock_pair(uid, p_target_user_id);

  -- A block in either direction keeps the pair apart; there is nothing to
  -- bring back, so the pass stays and the answer is honest about it.
  if exists (
    select 1 from public.blocks b
    where (b.blocker_id = uid and b.blocked_id = p_target_user_id)
       or (b.blocker_id = p_target_user_id and b.blocked_id = uid)
  ) then
    return false;
  end if;

  delete from public.decisions d
  where d.actor_id = uid
    and d.target_id = p_target_user_id
    and d.decision = 'pass'
    and d.created_at >= now() - interval '60 seconds'
  returning d.id into removed_id;

  return removed_id is not null;
end;
$$;

revoke all on function public.undo_my_pass(uuid) from public, anon;
grant execute on function public.undo_my_pass(uuid) to authenticated;

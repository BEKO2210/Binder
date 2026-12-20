-- A pass used to be final the moment the card left the screen. With a pool of
-- a few dozen people that is expensive: one slip of the thumb removed somebody
-- from the deck for good, and the only way back was a hand-edited row in
-- production.
--
-- undo_my_pass takes back the caller's own pass on one person, and only within
-- a short window after it was recorded. A bind is never undone here: a bind can
-- already have created a match and told the other person, and taking that back
-- is unmatching, which has its own path. The window on the server is wider
-- than the button on the phone, because a pass sent from the offline queue
-- reaches the server later than it was made.

create or replace function public.undo_my_pass(p_target_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path to ''
as $$
declare
  uid uuid := auth.uid();
  removed_id uuid;
  removed_at timestamptz;
begin
  if uid is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if p_target_user_id is null or p_target_user_id = uid then
    raise exception 'Invalid undo target.' using errcode = '22023';
  end if;

  perform private.lock_pair(uid, p_target_user_id);

  delete from public.decisions d
  where d.actor_id = uid
    and d.target_id = p_target_user_id
    and d.decision = 'pass'
    and d.created_at >= now() - interval '60 seconds'
  returning d.id, d.created_at into removed_id, removed_at;

  if removed_id is null then
    return false;
  end if;

  -- The ranking log recorded this card as passed. It is shown again now, so
  -- the impression goes back to undecided instead of counting a pass that no
  -- longer exists.
  update private.discovery_impressions di
  set decision = null,
      decided_at = null
  where di.viewer_id = uid
    and di.candidate_id = p_target_user_id
    and di.decision = 'pass'
    and di.decided_at = removed_at;

  delete from private.beta_server_events e
  where e.user_id = uid
    and e.event_name = 'decision_pass'
    and e.entity_id = removed_id;

  return true;
end;
$$;

revoke all on function public.undo_my_pass(uuid) from public, anon;
grant execute on function public.undo_my_pass(uuid) to authenticated;

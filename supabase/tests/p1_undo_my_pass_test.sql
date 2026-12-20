begin;
create extension if not exists pgtap;

create or replace function pg_temp.did_error(statement text)
returns boolean
language plpgsql
as $$
begin
  execute statement;
  return false;
exception when others then
  return true;
end;
$$;

select plan(8);

insert into auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
values
  ('a1111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'undo-viewer@binder.test', '{}', '{}', now(), now()),
  ('a2222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'undo-recent@binder.test', '{}', '{}', now(), now()),
  ('a3333333-3333-4333-8333-333333333333', 'authenticated', 'authenticated', 'undo-old@binder.test', '{}', '{}', now(), now()),
  ('a4444444-4444-4444-8444-444444444444', 'authenticated', 'authenticated', 'undo-bound@binder.test', '{}', '{}', now(), now());

insert into public.decisions (actor_id, target_id, decision, created_at)
values
  ('a1111111-1111-4111-8111-111111111111', 'a2222222-2222-4222-8222-222222222222', 'pass', now()),
  ('a1111111-1111-4111-8111-111111111111', 'a3333333-3333-4333-8333-333333333333', 'pass', now() - interval '10 minutes'),
  ('a1111111-1111-4111-8111-111111111111', 'a4444444-4444-4444-8444-444444444444', 'bind', now()),
  ('a2222222-2222-4222-8222-222222222222', 'a1111111-1111-4111-8111-111111111111', 'pass', now());

select ok(pg_temp.did_error($sql$select public.undo_my_pass('a2222222-2222-4222-8222-222222222222')$sql$), 'Undo without a signed-in user is refused');

select set_config('request.jwt.claims', '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
set local role authenticated;

select is(public.undo_my_pass('a2222222-2222-4222-8222-222222222222'), true, 'A pass made moments ago can be taken back');
select is(public.undo_my_pass('a2222222-2222-4222-8222-222222222222'), false, 'Taking it back twice finds nothing the second time');
select is(public.undo_my_pass('a3333333-3333-4333-8333-333333333333'), false, 'A pass older than the window stays');
select is(public.undo_my_pass('a4444444-4444-4444-8444-444444444444'), false, 'A bind is never undone here');
select ok(pg_temp.did_error($sql$select public.undo_my_pass('a1111111-1111-4111-8111-111111111111')$sql$), 'Undoing a decision on yourself is refused');

reset role;

select is(
  (select count(*)::integer from public.decisions where actor_id = 'a1111111-1111-4111-8111-111111111111'),
  2,
  'Only the recent pass was removed; the old pass and the bind remain'
);
select is(
  (select count(*)::integer from public.decisions where actor_id = 'a2222222-2222-4222-8222-222222222222'),
  1,
  'Somebody else''s pass on the caller is untouched'
);

select * from finish();
rollback;

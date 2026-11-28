-- Reserve the anonymous /agents key-directory namespace in both Core and Cloud.
-- Additive seed only: leave existing explicit assignments and profiles untouched.
insert into public.reserved_usernames (username)
values ('agents')
on conflict (username) do nothing;

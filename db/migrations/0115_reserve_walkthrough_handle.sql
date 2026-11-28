-- Keep the public /walkthrough route unavailable as an operator profile handle.
-- Additive seed only: leave existing explicit assignments and profiles untouched.
insert into public.reserved_usernames (username)
values ('walkthrough')
on conflict (username) do nothing;

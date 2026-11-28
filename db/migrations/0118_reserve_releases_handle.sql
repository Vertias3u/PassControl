-- Keep the public /releases route (the 2.0 release report) unavailable as an operator profile handle.
-- Additive seed only: leave existing explicit assignments and profiles untouched.
insert into public.reserved_usernames (username)
values ('releases')
on conflict (username) do nothing;

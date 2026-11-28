-- Keep the public /proofs and /hijack routes unavailable as operator profile handles.
-- Additive seed only: leave existing explicit assignments and profiles untouched.
insert into public.reserved_usernames (username)
values ('proofs'), ('hijack')
on conflict (username) do nothing;

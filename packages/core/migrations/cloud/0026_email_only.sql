-- Email only: Flarepunk no longer reads or stores a person's name. The sign-in email stays (it is the username).
-- The columns remain because SQLite drops are table rebuilds; they are cleared here and never written again.
UPDATE connections SET user_first_name = NULL, user_last_name = NULL;
UPDATE feedback SET user_name = NULL;

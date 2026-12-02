UPDATE accounts SET email = lower(email);
ALTER TABLE accounts ADD COLUMN tenant_id uuid NOT NULL;
CREATE INDEX accounts_email_idx ON accounts(email);

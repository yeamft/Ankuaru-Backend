-- Approved resources are emailed to the trader. Traders who sign in with
-- their phone have no account email, so they give one when they ask; it is
-- kept on the trader to fill in their next request.
ALTER TABLE traders ADD COLUMN IF NOT EXISTS contact_email text;
ALTER TABLE traders DROP CONSTRAINT IF EXISTS traders_contact_email_check;
ALTER TABLE traders ADD CONSTRAINT traders_contact_email_check
  CHECK (contact_email = lower(btrim(contact_email)));

-- Where each request's resource is sent, and whether the email went out.
ALTER TABLE resource_access_requests ADD COLUMN IF NOT EXISTS delivery_email text;
ALTER TABLE resource_access_requests ADD COLUMN IF NOT EXISTS emailed_at timestamptz;
ALTER TABLE resource_access_requests ADD COLUMN IF NOT EXISTS email_error text;

-- Admins can take back access they gave.
ALTER TABLE resource_access_requests DROP CONSTRAINT IF EXISTS resource_access_requests_status_check;
ALTER TABLE resource_access_requests ADD CONSTRAINT resource_access_requests_status_check
  CHECK (status IN ('Pending', 'Approved', 'Rejected', 'Revoked'));

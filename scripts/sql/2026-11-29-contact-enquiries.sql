-- Contact page enquiries (Contact us form). Additive and idempotent: safe to run repeatedly.
CREATE TABLE IF NOT EXISTS contact_enquiries (
  id              bigserial    PRIMARY KEY,
  first_name      text         NOT NULL,
  surname         text,
  email           text         NOT NULL,
  phone           text,
  call_consent    boolean      NOT NULL DEFAULT false,
  message         text         NOT NULL,
  status          text         NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'replied', 'closed')),
  ip              text,
  user_agent      text,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contact_enquiries_created_idx ON contact_enquiries (created_at DESC);
CREATE INDEX IF NOT EXISTS contact_enquiries_status_idx  ON contact_enquiries (status, created_at DESC);

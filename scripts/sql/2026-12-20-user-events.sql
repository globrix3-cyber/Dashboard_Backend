-- Signed-in user activity for Admin → Users (logins, sign-ups, "active" pings, product views).
-- Additive and idempotent: safe to run repeatedly. Guests are never recorded.
CREATE TABLE IF NOT EXISTS user_events (
  id          bigserial    PRIMARY KEY,
  user_id     uuid         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event       text         NOT NULL CHECK (event IN ('signup', 'login', 'active', 'product_view')),
  product_id  uuid         REFERENCES products(id) ON DELETE SET NULL,
  country     char(2),
  device      text,
  created_at  timestamptz  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_events_user_idx    ON user_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_events_created_idx ON user_events (created_at DESC);

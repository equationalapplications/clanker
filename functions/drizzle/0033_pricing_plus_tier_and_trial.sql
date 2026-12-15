-- Pricing update (Dec 2026):
--   1. Allow the new "Plus" subscription tier (monthly_10, $9.99 / 15,000 Power).
--   2. New signups get 2,500 Power (was 5,000); the rest of the free trial is a
--      250-Power daily claim for the first 10 days (credit_transactions rows with
--      reason 'trial_daily', reference_id 'trial_day_<n>', type 'signup'), so the
--      worst-case free grant stays 5,000 Power per user.
-- Existing users and their balances are unchanged.

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS plan_tier_check;
ALTER TABLE subscriptions
  ADD CONSTRAINT plan_tier_check
  CHECK (plan_tier IN ('free', 'monthly_10', 'monthly_20', 'monthly_50', 'payg'));

CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS trigger AS $$
BEGIN
  INSERT INTO subscriptions (
    user_id,
    plan_tier,
    plan_status,
    current_credits,
    created_at,
    updated_at
  ) VALUES (
    NEW.id,
    'free',
    'active',
    2500,
    NOW(),
    NOW()
  )
  ON CONFLICT (user_id) DO NOTHING;

  -- Idempotency is delegated to credit_transactions_idempotency_idx (see 0021).
  INSERT INTO credit_transactions (
    user_id,
    delta,
    reason,
    reference_id,
    initial_amount,
    remaining_balance,
    transaction_type,
    expires_at,
    created_at
  ) VALUES (
    NEW.id,
    2500,
    'signup',
    'signup',
    2500,
    2500,
    'signup',
    NULL,
    NOW()
  )
  ON CONFLICT (user_id, reason, reference_id) WHERE reference_id IS NOT NULL DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql VOLATILE;

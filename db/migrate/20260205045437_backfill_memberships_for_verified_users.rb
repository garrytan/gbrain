class BackfillMembershipsForVerifiedUsers < ActiveRecord::Migration[8.1]
  def up
    # Grandfathers existing verified users into the new Membership system.
    # They get an active membership without needing to apply.
    execute <<~SQL
      INSERT INTO memberships (
        user_id, location, civic_issues, civic_engagement, why_join, referral_source,
        status, membership_type, activation_source,
        applied_at, approved_at, activated_at, expires_at,
        created_at, updated_at
      )
      SELECT
        u.id,
        'Existing member',
        'Existing member',
        'Existing member',
        'Existing verified member — grandfathered in before the membership application process was introduced.',
        'Existing member',
        'active',
        'standard',
        'receipt',
        u.created_at,
        u.created_at,
        u.created_at,
        NOW() + INTERVAL '1 year',
        NOW(),
        NOW()
      FROM users u
      WHERE u.verification_status = 'verified'
        AND NOT EXISTS (
          SELECT 1 FROM memberships m WHERE m.user_id = u.id
        )
    SQL
  end

  def down
    execute <<~SQL
      DELETE FROM memberships
      WHERE why_join = 'Existing verified member — grandfathered in before the membership application process was introduced.'
    SQL
  end
end

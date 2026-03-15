class CreateLinkedEmails < ActiveRecord::Migration[8.0]
  def up
    create_table :linked_emails do |t|
      t.references :user, null: false, foreign_key: true
      t.string :email, null: false
      t.string :provider
      t.string :uid
      t.datetime :verified_at
      t.string :source, null: false

      t.timestamps
    end

    add_index :linked_emails, :email, unique: true
    add_index :linked_emails, [:provider, :uid], unique: true, where: "provider IS NOT NULL AND uid IS NOT NULL", name: "index_linked_emails_on_provider_uid"

    # Backfill: link source emails from past account merges to their target users.
    # Source users are blocked (merged_into_id set, blocked_at set). For each,
    # create a verified linked_email on the target so inbound emails route correctly.
    execute <<~SQL
      INSERT INTO linked_emails (user_id, email, verified_at, source, created_at, updated_at)
      SELECT
        u.merged_into_id,
        u.email_address,
        u.merged_at,
        'admin_merge',
        NOW(),
        NOW()
      FROM users u
      WHERE u.merged_into_id IS NOT NULL
        AND u.merged_at IS NOT NULL
        -- Target must exist and not be blocked
        AND EXISTS (
          SELECT 1 FROM users t
          WHERE t.id = u.merged_into_id
            AND t.blocked_at IS NULL
        )
        -- Don't create if email already exists in linked_emails
        AND NOT EXISTS (
          SELECT 1 FROM linked_emails le
          WHERE le.email = u.email_address
        )
        -- Don't create if source email matches target's primary email
        AND u.email_address != (
          SELECT t2.email_address FROM users t2 WHERE t2.id = u.merged_into_id
        )
    SQL
  end

  def down
    drop_table :linked_emails
  end
end

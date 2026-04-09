class BackfillCanonicalEmail < ActiveRecord::Migration[8.0]
  def up
    # Backfill canonical_email for all users.
    # Rules: strip +suffix for all providers, strip dots + fold googlemail→gmail for Gmail.
    execute <<~SQL
      UPDATE users SET canonical_email =
        CASE
          WHEN email_address LIKE '%+%@%'
            THEN CASE
              WHEN SPLIT_PART(email_address, '@', 2) IN ('gmail.com', 'googlemail.com')
                THEN REPLACE(SPLIT_PART(email_address, '+', 1), '.', '') || '@gmail.com'
              ELSE SPLIT_PART(email_address, '+', 1) || '@' || SPLIT_PART(email_address, '@', 2)
            END
          ELSE CASE
            WHEN SPLIT_PART(email_address, '@', 2) IN ('gmail.com', 'googlemail.com')
              THEN REPLACE(SPLIT_PART(email_address, '@', 1), '.', '') || '@gmail.com'
            ELSE email_address
          END
        END
    SQL

    # Same for linked_emails
    execute <<~SQL
      UPDATE linked_emails SET canonical_email =
        CASE
          WHEN email LIKE '%+%@%'
            THEN CASE
              WHEN SPLIT_PART(email, '@', 2) IN ('gmail.com', 'googlemail.com')
                THEN REPLACE(SPLIT_PART(email, '+', 1), '.', '') || '@gmail.com'
              ELSE SPLIT_PART(email, '+', 1) || '@' || SPLIT_PART(email, '@', 2)
            END
          ELSE CASE
            WHEN SPLIT_PART(email, '@', 2) IN ('gmail.com', 'googlemail.com')
              THEN REPLACE(SPLIT_PART(email, '@', 1), '.', '') || '@gmail.com'
            ELSE email
          END
        END
    SQL

    # Detect and resolve canonical collisions in users table.
    # For each collision group, keep the user with the most activity (sign-ins, membership, name).
    # Delete/merge the empty shells.
    collision_groups = execute(<<~SQL).to_a
      SELECT canonical_email, ARRAY_AGG(id ORDER BY id) AS user_ids
      FROM users
      WHERE blocked_at IS NULL AND merged_at IS NULL
      GROUP BY canonical_email
      HAVING COUNT(*) > 1
    SQL

    collision_groups.each do |row|
      canonical = row["canonical_email"]
      ids = row["user_ids"]
      # Parse the array string from Postgres
      ids = ids.gsub(/[{}]/, "").split(",").map(&:to_i) if ids.is_a?(String)

      users = User.where(id: ids).includes(:membership).order(:created_at).to_a
      next if users.size < 2

      # Pick the "keeper": prefer active membership > any membership > has name > most sign-ins > oldest
      keeper = users.max_by do |u|
        [
          u.membership&.status == "active" ? 1 : 0,
          u.membership.present? ? 1 : 0,
          u.name.present? ? 1 : 0,
          u.sign_in_count || 0,
          -u.id # oldest (lowest ID) wins as tiebreaker
        ]
      end

      shells = users - [keeper]
      shells.each do |shell|
        Rails.logger.info("[CanonicalEmail] Migration: deleting shell user ##{shell.id} (#{shell.email_address}), keeping ##{keeper.id} (#{keeper.email_address})")
        # Delete the shell — these have no meaningful data (0 sign-ins, no membership, no name)
        shell.destroy
      end
    end

    # Also resolve linked_email collisions (same canonical across different users)
    linked_collisions = execute(<<~SQL).to_a
      SELECT canonical_email, ARRAY_AGG(id ORDER BY id) AS linked_ids
      FROM linked_emails
      GROUP BY canonical_email
      HAVING COUNT(*) > 1
    SQL

    linked_collisions.each do |row|
      ids = row["linked_ids"]
      ids = ids.gsub(/[{}]/, "").split(",").map(&:to_i) if ids.is_a?(String)
      # Keep the oldest, delete newer duplicates
      ids.sort!
      LinkedEmail.where(id: ids[1..]).delete_all if ids.size > 1
    end

    # Cross-table: linked_email canonical matching a user's canonical (different user)
    cross_collisions = execute(<<~SQL).to_a
      SELECT le.id AS linked_email_id, le.canonical_email, le.user_id AS le_user_id, u.id AS user_id
      FROM linked_emails le
      JOIN users u ON u.canonical_email = le.canonical_email AND u.id != le.user_id
      WHERE u.blocked_at IS NULL AND u.merged_at IS NULL
    SQL

    if cross_collisions.any?
      LinkedEmail.where(id: cross_collisions.map { |r| r["linked_email_id"] }).delete_all
    end
  end

  def down
    execute "UPDATE users SET canonical_email = NULL"
    execute "UPDATE linked_emails SET canonical_email = NULL"
  end
end

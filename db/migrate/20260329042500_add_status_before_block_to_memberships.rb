class AddStatusBeforeBlockToMemberships < ActiveRecord::Migration[8.0]
  def change
    add_column :memberships, :status_before_block, :string

    reversible do |dir|
      dir.up do
        # Backfill: for users who are blocked (blocked_at set) but whose membership
        # hasn't been synced to "blocked" yet, store the current status and transition.
        execute <<~SQL
          UPDATE memberships
          SET status_before_block = memberships.status,
              status = 'blocked',
              last_activity_at = NOW()
          FROM users
          WHERE users.id = memberships.user_id
            AND users.blocked_at IS NOT NULL
            AND memberships.status != 'blocked'
        SQL
      end
    end
  end
end

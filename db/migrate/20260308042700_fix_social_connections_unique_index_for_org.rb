# The unique index on (user_id, provider) WHERE disconnected_at IS NULL
# blocks org X connections when the same admin user already has a personal
# X connection. Fix: include COALESCE(organization_id, 0) so personal
# (organization_id NULL → 0) and org (organization_id set) are distinct.
class FixSocialConnectionsUniqueIndexForOrg < ActiveRecord::Migration[7.2]
  def up
    remove_index :social_connections, name: :idx_social_connections_active_user_provider

    execute <<~SQL
      CREATE UNIQUE INDEX idx_social_connections_active_user_provider
        ON social_connections (user_id, provider, COALESCE(organization_id, 0))
        WHERE disconnected_at IS NULL
    SQL
  end

  def down
    remove_index :social_connections, name: :idx_social_connections_active_user_provider

    execute <<~SQL
      CREATE UNIQUE INDEX idx_social_connections_active_user_provider
        ON social_connections (user_id, provider)
        WHERE disconnected_at IS NULL
    SQL
  end
end

class AddOrganizationIdToSocialConnections < ActiveRecord::Migration[8.0]
  def change
    add_reference :social_connections, :organization, foreign_key: true, null: true

    # One active org connection per provider per organization
    add_index :social_connections, [:organization_id, :provider],
      where: "disconnected_at IS NULL AND organization_id IS NOT NULL",
      unique: true,
      name: "idx_social_connections_org_provider_active"
  end
end

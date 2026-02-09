class AddDisconnectedAtToSocialConnections < ActiveRecord::Migration[8.1]
  def change
    add_column :social_connections, :disconnected_at, :datetime

    # Remove old unique indexes that prevent multiple records per user+provider
    remove_index :social_connections, name: "index_social_connections_on_user_id_and_provider"
    remove_index :social_connections, name: "index_social_connections_on_provider_and_uid"

    # Add partial unique indexes (only enforce uniqueness on active connections)
    add_index :social_connections, [:user_id, :provider],
      unique: true, where: "disconnected_at IS NULL",
      name: "idx_social_connections_active_user_provider"
    add_index :social_connections, [:provider, :uid],
      unique: true, where: "disconnected_at IS NULL",
      name: "idx_social_connections_active_provider_uid"
  end
end

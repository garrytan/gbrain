class AddEncryptedTokensToSocialConnections < ActiveRecord::Migration[8.1]
  def change
    add_column :social_connections, :access_token, :text
    add_column :social_connections, :refresh_token, :text
    add_column :social_connections, :token_expires_at, :datetime
  end
end

class CreateSocialConnections < ActiveRecord::Migration[8.1]
  def change
    create_table :social_connections do |t|
      t.references :user, null: false, foreign_key: true
      t.string :provider, null: false
      t.string :uid, null: false
      t.string :username
      t.string :display_name
      t.string :profile_url
      t.string :profile_image_url
      t.jsonb :raw_data, default: {}
      t.datetime :verified_at, null: false

      t.timestamps
    end

    add_index :social_connections, [:user_id, :provider], unique: true
    add_index :social_connections, [:provider, :uid], unique: true
  end
end

class CreateLinkClicks < ActiveRecord::Migration[8.1]
  def change
    create_table :link_clicks do |t|
      t.references :short_link, null: false, foreign_key: true
      t.references :user, foreign_key: true
      t.references :user_email, foreign_key: true
      t.string :ip_address
      t.string :user_agent, limit: 500
      t.string :referrer, limit: 2000

      t.timestamps
    end

    add_index :link_clicks, [:short_link_id, :created_at]
    add_index :link_clicks, [:user_id, :created_at]
  end
end

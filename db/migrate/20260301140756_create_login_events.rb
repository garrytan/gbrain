class CreateLoginEvents < ActiveRecord::Migration[8.1]
  def change
    create_table :login_events do |t|
      t.references :user, null: false, foreign_key: true
      t.string :ip_address
      t.decimal :latitude, precision: 10, scale: 7
      t.decimal :longitude, precision: 10, scale: 7
      t.string :city
      t.string :country
      t.string :user_agent
      t.datetime :created_at, null: false
    end

    add_index :login_events, [:user_id, :created_at]
    add_index :login_events, :ip_address
  end
end

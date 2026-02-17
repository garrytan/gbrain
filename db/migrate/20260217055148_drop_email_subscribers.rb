class DropEmailSubscribers < ActiveRecord::Migration[8.1]
  def up
    drop_table :email_subscribers, if_exists: true
  end

  def down
    create_table :email_subscribers do |t|
      t.string :email, null: false
      t.string :source_url
      t.jsonb :utm_params, default: {}
      t.timestamps
    end
    add_index :email_subscribers, :email, unique: true
  end
end

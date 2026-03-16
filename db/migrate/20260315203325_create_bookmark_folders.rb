class CreateBookmarkFolders < ActiveRecord::Migration[8.1]
  def change
    create_table :bookmark_folders do |t|
      t.string :name, null: false
      t.references :notify_user, foreign_key: { to_table: :users }, null: true
      t.references :created_by, null: false, foreign_key: { to_table: :users }

      t.timestamps
    end

    add_index :bookmark_folders, :name, unique: true

    # Seed default folder — code references this by name, so it must exist on deploy.
    # Uses admin@garryslist.org as created_by (system admin).
    reversible do |dir|
      dir.up do
        admin = execute("SELECT id FROM users WHERE email_address = 'admin@garryslist.org' LIMIT 1").first
        sanjana = execute("SELECT id FROM users WHERE email_address = 'sanjana@garryslist.org' LIMIT 1").first

        if admin
          admin_id = admin["id"]
          notify_user_id = sanjana ? sanjana["id"] : "NULL"
          execute <<~SQL
            INSERT INTO bookmark_folders (name, notify_user_id, created_by_id, created_at, updated_at)
            VALUES ('Ready for Editor Review', #{notify_user_id}, #{admin_id}, NOW(), NOW())
          SQL
        end
      end
    end
  end
end

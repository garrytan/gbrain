class AddBookmarkFolderToPostNotes < ActiveRecord::Migration[8.1]
  def change
    create_table :bookmark_folder_notifiers do |t|
      t.references :bookmark_folder, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true

      t.timestamps
    end

    add_index :bookmark_folder_notifiers, [:bookmark_folder_id, :user_id], unique: true

    add_reference :post_notes, :bookmark_folder, foreign_key: true, null: true

    # Seed "Ready for Editor Review" folder with sanjana as notifier.
    # Code references this by name, so it must exist on deploy.
    reversible do |dir|
      dir.up do
        admin = execute("SELECT id FROM users WHERE email_address = 'admin@garryslist.org' LIMIT 1").first
        sanjana = execute("SELECT id FROM users WHERE email_address = 'sanjana@garryslist.org' LIMIT 1").first

        if admin
          admin_id = admin["id"]
          execute <<~SQL
            INSERT INTO bookmark_folders (name, created_by_id, created_at, updated_at)
            VALUES ('Ready for Editor Review', #{admin_id}, NOW(), NOW())
          SQL

          if sanjana
            folder = execute("SELECT id FROM bookmark_folders WHERE name = 'Ready for Editor Review' LIMIT 1").first
            execute <<~SQL
              INSERT INTO bookmark_folder_notifiers (bookmark_folder_id, user_id, created_at, updated_at)
              VALUES (#{folder["id"]}, #{sanjana["id"]}, NOW(), NOW())
            SQL
          end
        end
      end
    end
  end
end

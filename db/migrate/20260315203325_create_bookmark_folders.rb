class CreateBookmarkFolders < ActiveRecord::Migration[8.1]
  def change
    create_table :bookmark_folders do |t|
      t.string :name, null: false
      t.references :created_by, null: false, foreign_key: { to_table: :users }

      t.timestamps
    end

    add_index :bookmark_folders, :name, unique: true
  end
end

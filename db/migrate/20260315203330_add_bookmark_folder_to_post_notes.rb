class AddBookmarkFolderToPostNotes < ActiveRecord::Migration[8.1]
  def change
    add_reference :post_notes, :bookmark_folder, foreign_key: true, null: true
  end
end

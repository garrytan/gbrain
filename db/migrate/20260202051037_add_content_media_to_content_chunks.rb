class AddContentMediaToContentChunks < ActiveRecord::Migration[8.1]
  def change
    add_reference :content_chunks, :content_media, foreign_key: true, null: true
  end
end

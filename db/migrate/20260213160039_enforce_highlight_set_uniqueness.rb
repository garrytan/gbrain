class EnforceHighlightSetUniqueness < ActiveRecord::Migration[8.1]
  def change
    remove_index :highlight_sets, :content_media_id
    add_index :highlight_sets, :content_media_id, unique: true
  end
end

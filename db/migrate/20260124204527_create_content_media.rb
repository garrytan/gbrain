class CreateContentMedia < ActiveRecord::Migration[8.1]
  def change
    create_table :content_media do |t|
      t.references :content_source, null: false, foreign_key: true
      t.string :media_type, null: false  # photo, video, animated_gif, youtube
      t.integer :position, null: false, default: 0
      t.string :original_url  # Original URL (twitter media URL, youtube URL, etc.)
      t.string :source_id  # External ID (twitter media_id, youtube video_id, etc.)
      t.text :extracted_text  # OCR text for images, transcript for videos
      t.datetime :ocr_completed_at
      t.jsonb :metadata, default: {}  # Duration, dimensions, thumbnails, etc.

      t.timestamps
    end

    add_index :content_media, [:content_source_id, :position]
    add_index :content_media, :source_id
    add_index :content_media, :media_type
  end
end

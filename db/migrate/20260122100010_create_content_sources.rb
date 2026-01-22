class CreateContentSources < ActiveRecord::Migration[8.1]
  def change
    create_table :content_sources do |t|
      t.string :source_type, null: false  # blog_post, substack, tweet, growsf, cayimby
      t.string :source_url, null: false
      t.string :title
      t.string :author
      t.datetime :published_at
      t.text :raw_content                 # Full extracted text
      t.string :content_hash              # For deduplication/change detection
      t.datetime :last_fetched_at
      t.datetime :last_embedded_at
      t.jsonb :metadata, default: {}      # {tags: [...], category: "housing"}

      t.timestamps
    end

    add_index :content_sources, :source_url, unique: true
    add_index :content_sources, :source_type
  end
end

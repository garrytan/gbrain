class CreateStories < ActiveRecord::Migration[8.1]
  def change
    create_table :stories do |t|
      t.string :title, null: false
      t.text :tldr
      t.string :status, null: false, default: "draft"
      t.integer :position, default: 0
      t.datetime :generated_at
      t.integer :post_count, default: 0
      t.datetime :latest_post_at
      t.timestamps
    end

    add_index :stories, :status
    add_index :stories, :latest_post_at

    create_table :story_posts do |t|
      t.references :story, null: false, foreign_key: true
      t.references :post, null: false, foreign_key: true
      t.timestamps
    end

    add_index :story_posts, [:story_id, :post_id], unique: true, name: "idx_story_posts_unique"

    create_table :story_channels do |t|
      t.references :story, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.timestamps
    end

    add_index :story_channels, [:story_id, :channel_id], unique: true, name: "idx_story_channels_unique"
  end
end

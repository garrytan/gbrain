class CreateStories < ActiveRecord::Migration[8.0]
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
  end
end

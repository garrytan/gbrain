class CreateAwardNominees < ActiveRecord::Migration[8.0]
  def change
    create_table :award_nominees do |t|
      t.references :award_category, null: false, foreign_key: true
      t.string :slug, null: false
      t.string :name, null: false
      t.text :tagline
      t.text :expanded_bio
      t.string :link_url
      t.string :link_label
      t.string :photo_source_url
      t.decimal :photo_scale, precision: 4, scale: 2
      t.string :photo_position
      t.string :video_id
      t.integer :position, null: false, default: 0
      t.timestamps
    end

    add_index :award_nominees, [:award_category_id, :slug], unique: true
    add_index :award_nominees, [:award_category_id, :position]
  end
end

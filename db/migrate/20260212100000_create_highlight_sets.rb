class CreateHighlightSets < ActiveRecord::Migration[8.0]
  def change
    create_table :highlight_sets do |t|
      t.references :content_media, null: false, foreign_key: { to_table: :content_media }
      t.references :user, null: false, foreign_key: true
      t.string :intent
      t.text :instructions
      t.text :post_context
      t.jsonb :ocr_data, default: {}
      t.jsonb :options, default: []
      t.integer :active_option_index
      t.jsonb :active_regions, default: []
      t.timestamps
    end
  end
end

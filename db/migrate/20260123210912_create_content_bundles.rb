class CreateContentBundles < ActiveRecord::Migration[8.1]
  def change
    create_table :content_bundles do |t|
      t.references :root_content_source, null: false,
                   foreign_key: { to_table: :content_sources }
      t.string :bundle_type, null: false
      t.text :formatted_context
      t.datetime :context_generated_at
      t.jsonb :metadata, default: {}
      t.timestamps
    end

    create_table :content_bundle_items do |t|
      t.references :content_bundle, null: false, foreign_key: true
      t.references :content_source, null: false, foreign_key: true
      t.integer :position, null: false
      t.string :role
      t.timestamps
    end

    add_index :content_bundle_items, [:content_bundle_id, :position]
  end
end

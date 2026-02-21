class CreateWriters < ActiveRecord::Migration[8.0]
  def change
    create_table :writers do |t|
      t.string :name, null: false
      t.string :canonical_name, null: false
      t.string :slug, null: false
      t.references :publication, foreign_key: true, null: true
      t.text :bio
      t.timestamps
    end

    add_index :writers, :canonical_name, unique: true
    add_index :writers, :slug, unique: true

    add_reference :content_sources, :writer, foreign_key: true, null: true
    add_reference :article_analyses, :writer, foreign_key: true, null: true
  end
end

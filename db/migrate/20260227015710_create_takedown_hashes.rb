class CreateTakedownHashes < ActiveRecord::Migration[8.0]
  def change
    create_table :takedown_hashes do |t|
      t.string :content_hash, null: false
      t.references :content_media, foreign_key: { to_table: :content_media }
      t.timestamps
    end

    add_index :takedown_hashes, :content_hash, unique: true
  end
end

class CreatePostClassifications < ActiveRecord::Migration[8.1]
  def change
    create_table :post_classifications do |t|
      t.references :post, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.float :confidence, null: false, default: 1.0
      t.boolean :inherited, default: true  # true if copied from ContentBundle
      t.timestamps
    end

    add_index :post_classifications, [:post_id, :channel_id], unique: true, name: "idx_post_class_unique"
  end
end

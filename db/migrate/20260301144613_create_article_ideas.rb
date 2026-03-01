class CreateArticleIdeas < ActiveRecord::Migration[8.0]
  def change
    create_table :article_ideas do |t|
      t.references :user, null: false, foreign_key: true
      t.text :body, null: false
      t.string :status, null: false, default: "pending"
      t.jsonb :enrichment_data, null: false, default: {}
      t.references :post, null: true, foreign_key: { on_delete: :nullify }
      t.datetime :admin_read_at

      t.timestamps
    end

    add_index :article_ideas, :status

    add_reference :posts, :article_idea, null: true, foreign_key: true
  end
end

class CreateUserNotes < ActiveRecord::Migration[8.1]
  def change
    create_table :user_notes do |t|
      t.references :user, null: false, foreign_key: true
      t.references :author, foreign_key: { to_table: :users }
      t.text :body, null: false
      t.timestamps
    end

    add_index :user_notes, [:user_id, :created_at]
  end
end

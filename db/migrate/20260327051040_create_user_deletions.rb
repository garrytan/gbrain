class CreateUserDeletions < ActiveRecord::Migration[8.1]
  def change
    create_table :user_deletions do |t|
      t.string :email_hash, null: false, index: true
      t.string :reason, null: false
      t.references :deleted_by, foreign_key: { to_table: :users }
      t.timestamps
    end
  end
end

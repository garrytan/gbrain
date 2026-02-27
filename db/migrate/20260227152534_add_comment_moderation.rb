class AddCommentModeration < ActiveRecord::Migration[8.1]
  def change
    add_column :comments, :moderation_status, :string, default: "visible", null: false
    add_column :comments, :moderated_at, :datetime
    add_column :comments, :moderated_by_id, :bigint
    add_foreign_key :comments, :users, column: :moderated_by_id
    add_index :comments, :moderation_status

    add_column :users, :comments_require_approval, :boolean, default: false, null: false
  end
end

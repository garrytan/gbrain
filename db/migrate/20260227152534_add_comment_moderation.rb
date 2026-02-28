class AddCommentModeration < ActiveRecord::Migration[8.1]
  def change
    add_column :comments, :moderation_status, :string, default: "visible", null: false unless column_exists?(:comments, :moderation_status)
    add_column :comments, :moderated_at, :datetime unless column_exists?(:comments, :moderated_at)
    add_column :comments, :moderated_by_id, :bigint unless column_exists?(:comments, :moderated_by_id)
    add_foreign_key :comments, :users, column: :moderated_by_id unless foreign_key_exists?(:comments, column: :moderated_by_id)
    add_index :comments, :moderation_status unless index_exists?(:comments, :moderation_status)

    add_column :users, :comments_require_approval, :boolean, default: false, null: false unless column_exists?(:users, :comments_require_approval)
  end
end

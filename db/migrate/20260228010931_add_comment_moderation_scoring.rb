class AddCommentModerationScoring < ActiveRecord::Migration[8.1]
  def change
    add_column :comments, :moderation_score, :integer
    add_column :comments, :moderation_reasoning, :text
  end
end

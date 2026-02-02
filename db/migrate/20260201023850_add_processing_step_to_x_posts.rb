class AddProcessingStepToXPosts < ActiveRecord::Migration[8.0]
  def change
    add_column :x_posts, :processing_step, :string, default: "pending"
    add_column :x_posts, :processing_error, :text
    add_column :x_posts, :processing_attempted_at, :datetime

    add_index :x_posts, :processing_step
    add_index :x_posts, :processing_attempted_at
  end
end

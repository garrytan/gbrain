class AddCommentaryAndGenerationStatus < ActiveRecord::Migration[8.0]
  def change
    add_column :story_posts, :commentary, :text
    add_column :stories, :generation_status, :string, default: "idle"
  end
end

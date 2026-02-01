class RenameRevisionInstructionsToUserPrompt < ActiveRecord::Migration[8.0]
  def change
    # Rename for clarity: user_prompt better describes what this field holds
    # (user's additional instructions/URLs for post generation)
    rename_column :posts, :revision_instructions, :user_prompt
  end
end

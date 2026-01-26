class AddGenerationPromptAndResponseToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :generation_prompt, :text
    add_column :posts, :generation_response, :text
  end
end

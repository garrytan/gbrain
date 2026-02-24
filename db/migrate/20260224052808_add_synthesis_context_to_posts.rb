class AddSynthesisContextToPosts < ActiveRecord::Migration[8.0]
  def change
    add_column :posts, :synthesis_context, :jsonb
  end
end

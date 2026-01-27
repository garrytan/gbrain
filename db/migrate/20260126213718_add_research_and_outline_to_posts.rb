class AddResearchAndOutlineToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :research_context, :jsonb
    add_column :posts, :outline, :jsonb
  end
end

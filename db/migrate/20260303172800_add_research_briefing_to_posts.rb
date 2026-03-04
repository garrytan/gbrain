class AddResearchBriefingToPosts < ActiveRecord::Migration[8.0]
  def change
    add_column :posts, :research_briefing, :jsonb
  end
end

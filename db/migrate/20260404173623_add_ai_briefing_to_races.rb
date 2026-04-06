class AddAiBriefingToRaces < ActiveRecord::Migration[8.1]
  def change
    add_column :races, :ai_briefing, :jsonb
  end
end

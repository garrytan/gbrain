class AddShowPoliticalAiFeatureFlag < ActiveRecord::Migration[8.1]
  def up
    FeatureFlag.create!(
      key: "show_political_ai",
      enabled: false,
      description: "Show 'Your Political AI' in navbar and /apply benefits"
    )
  end

  def down
    FeatureFlag.find_by(key: "show_political_ai")&.destroy
  end
end

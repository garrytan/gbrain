class CreateShowActionGroupsFeatureFlag < ActiveRecord::Migration[8.1]
  def up
    FeatureFlag.create!(
      key: "show_action_groups",
      enabled: false,
      description: "Show Action Groups in navbar and allow public access to /action_groups"
    )
  end

  def down
    FeatureFlag.find_by(key: "show_action_groups")&.destroy
  end
end

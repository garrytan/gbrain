class CreateMissingFeatureFlags < ActiveRecord::Migration[8.1]
  def up
    execute <<~SQL
      INSERT INTO feature_flags (key, description, enabled, created_at, updated_at)
      VALUES ('conversational_onboarding', 'Enable lightweight signup (email + name + social) with conversational outreach instead of essay application', false, NOW(), NOW())
      ON CONFLICT (key) DO UPDATE SET description = EXCLUDED.description
    SQL

    execute <<~SQL
      INSERT INTO feature_flags (key, description, enabled, created_at, updated_at)
      VALUES ('election_data', 'Show Elections link in navbar and enable election data features', false, NOW(), NOW())
      ON CONFLICT (key) DO UPDATE SET description = EXCLUDED.description
    SQL
  end

  def down
    FeatureFlag.find_by(key: "conversational_onboarding")&.destroy
    FeatureFlag.find_by(key: "election_data")&.destroy
  end
end

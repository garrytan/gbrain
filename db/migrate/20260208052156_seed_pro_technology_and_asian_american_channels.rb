class SeedProTechnologyAndAsianAmericanChannels < ActiveRecord::Migration[8.1]
  def up
    execute <<~SQL
      INSERT INTO channels (channel_type, name, display_name, description, keywords, metadata, position, is_active, created_at, updated_at)
      VALUES
        ('issue', 'pro_technology', 'Pro-Technology & Innovation',
         'Technology optimism, innovation policy, building the future, startups, abundance agenda',
         '["technology","innovation","startup","abundance","progress","techno-optimism","build","silicon valley","venture capital","ai","nuclear","energy"]',
         '{}', 25, true, NOW(), NOW()),
        ('issue', 'asian_american', 'Asian American Issues',
         'Asian American representation, anti-Asian hate crimes, AAPI advocacy, model minority myth, affirmative action impact',
         '["asian american","aapi","anti-asian","chinatown","asian hate","stop asian hate","model minority","asian representation"]',
         '{}', 26, true, NOW(), NOW())
      ON CONFLICT (name) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        description = EXCLUDED.description,
        keywords = EXCLUDED.keywords,
        position = EXCLUDED.position,
        updated_at = NOW()
    SQL
  end

  def down
    execute <<~SQL
      DELETE FROM channels WHERE name IN ('pro_technology', 'asian_american')
    SQL
  end
end

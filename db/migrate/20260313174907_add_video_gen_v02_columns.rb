# frozen_string_literal: true

class AddVideoGenV02Columns < ActiveRecord::Migration[8.0]
  def change
    add_reference :video_gens, :x_post, null: true, foreign_key: true, index: true
    add_reference :video_gens, :post, null: true, foreign_key: true, index: true

    # Seed the auto_video_gen feature flag (disabled by default)
    reversible do |dir|
      dir.up do
        execute <<~SQL
          INSERT INTO feature_flags (key, enabled, created_at, updated_at)
          VALUES ('auto_video_gen', false, NOW(), NOW())
          ON CONFLICT (key) DO NOTHING
        SQL
      end
      dir.down do
        execute "DELETE FROM feature_flags WHERE key = 'auto_video_gen'"
      end
    end
  end
end

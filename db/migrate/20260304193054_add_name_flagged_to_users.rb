class AddNameFlaggedToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :name_flagged, :boolean, default: false, null: false
    add_column :users, :name_flag_reason, :string
    add_column :users, :name_flagged_at, :datetime

    # Enable real name gate by default
    reversible do |dir|
      dir.up do
        execute <<~SQL
          INSERT INTO feature_flags (key, description, enabled, created_at, updated_at)
          VALUES ('real_name_gate', 'Challenge suspicious or incomplete names at signup and account settings', true, NOW(), NOW())
          ON CONFLICT (key) DO NOTHING
        SQL
      end
    end
  end
end

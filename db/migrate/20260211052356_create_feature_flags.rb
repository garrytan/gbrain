class CreateFeatureFlags < ActiveRecord::Migration[8.1]
  def change
    create_table :feature_flags do |t|
      t.string :key, null: false
      t.boolean :enabled, null: false, default: false
      t.string :description

      t.timestamps
    end

    add_index :feature_flags, :key, unique: true

    reversible do |dir|
      dir.up do
        FeatureFlag.create!(
          key: "require_payment",
          enabled: false,
          description: "Require Stripe payment after application approval"
        )
      end
    end
  end
end

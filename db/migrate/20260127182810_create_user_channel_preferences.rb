class CreateUserChannelPreferences < ActiveRecord::Migration[8.1]
  def change
    create_table :user_channel_preferences do |t|
      t.references :user, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.string :stance                         # support/oppose/interested/neutral
      t.integer :confidence, default: 50       # 0-100
      t.string :source                         # profile_issue/profile_politician/memory/explicit
      t.text :reasoning

      t.timestamps

      t.index [:user_id, :channel_id], unique: true
    end
  end
end

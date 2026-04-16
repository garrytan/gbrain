class CreateNewsroomXAccounts < ActiveRecord::Migration[8.1]
  # Inline classes so future model renames/removals don't break this migration.
  class MigrationNewsroom < ActiveRecord::Base
    self.table_name = "newsrooms"
  end

  class MigrationXAccount < ActiveRecord::Base
    self.table_name = "x_accounts"
  end

  class MigrationJoin < ActiveRecord::Base
    self.table_name = "newsroom_x_accounts"
  end

  def up
    create_table :newsroom_x_accounts do |t|
      t.references :newsroom, null: false, foreign_key: true
      t.references :x_account, null: false, foreign_key: true
      t.boolean :active, null: false, default: true
      t.timestamps
    end
    add_index :newsroom_x_accounts, [:newsroom_id, :x_account_id], unique: true
    add_index :newsroom_x_accounts, [:newsroom_id, :active]

    gl = MigrationNewsroom.find_by(slug: "garrys-list")
    return unless gl

    already_joined = MigrationJoin.where(newsroom_id: gl.id).pluck(:x_account_id).to_set
    MigrationXAccount.where(active: true).find_each do |xa|
      next if already_joined.include?(xa.id)
      MigrationJoin.create!(newsroom_id: gl.id, x_account_id: xa.id, active: true,
        created_at: Time.current, updated_at: Time.current)
    end
  end

  def down
    drop_table :newsroom_x_accounts
  end
end

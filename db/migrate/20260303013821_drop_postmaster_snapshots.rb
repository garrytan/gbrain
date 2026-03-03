class DropPostmasterSnapshots < ActiveRecord::Migration[8.1]
  def up
    drop_table :postmaster_snapshots
  end

  def down
    raise ActiveRecord::IrreversibleMigration
  end
end

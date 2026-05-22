# Optimistic locking for the ChangeSet edit bridge. apply! re-reads each target
# row's lock_version at apply time; a concurrent admin-UI edit between propose
# and apply raises StaleObjectError instead of silently last-write-wins.
class AddLockVersionToEditableTables < ActiveRecord::Migration[8.0]
  TABLES = %i[people candidacies races organizations].freeze

  def change
    TABLES.each do |t|
      add_column t, :lock_version, :integer, default: 0, null: false
    end
  end
end

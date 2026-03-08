class DropOrphanedGroupNumberFromEventMeetingGroups < ActiveRecord::Migration[8.1]
  def up
    execute "ALTER TABLE event_meeting_groups DROP COLUMN IF EXISTS group_number"
  end

  def down
    # No-op: column was orphaned and should not be re-added
  end
end

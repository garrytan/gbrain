class AddMeetingAreaToEventMeetingGroups < ActiveRecord::Migration[8.1]
  def change
    add_column :event_meeting_groups, :meeting_area, :integer

    # Round-robin assign meeting areas (0–30) to existing groups
    reversible do |dir|
      dir.up do
        execute <<~SQL
          UPDATE event_meeting_groups
          SET meeting_area = sub.row_num % 31
          FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY position, id) - 1 AS row_num
            FROM event_meeting_groups
          ) sub
          WHERE event_meeting_groups.id = sub.id
        SQL
      end
    end
  end
end

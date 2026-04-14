class ReinterpretEventDatesAsPacificTime < ActiveRecord::Migration[8.1]
  # Before this change, Event#combine_date_and_time parsed admin input with
  # Time.zone.parse under the app's UTC default, so "April 27 6:30 PM" was
  # stored as 2026-04-27 18:30:00 UTC — but the admin meant Pacific Time.
  #
  # This migration re-interprets each stored wall clock in America/Los_Angeles
  # and rewrites the column with the correct UTC moment. After the migration
  # + the Event model change, Event#formatted_date renders the original
  # authorial intent (e.g., "April 27 at 6:30 PM").
  def up
    execute(<<~SQL)
      UPDATE events
      SET event_date = (event_date AT TIME ZONE 'America/Los_Angeles')::timestamp
      WHERE event_date IS NOT NULL;
    SQL
  end

  def down
    execute(<<~SQL)
      UPDATE events
      SET event_date = (event_date::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')
      WHERE event_date IS NOT NULL;
    SQL
  end
end

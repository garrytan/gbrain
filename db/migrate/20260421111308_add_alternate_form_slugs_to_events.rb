class AddAlternateFormSlugsToEvents < ActiveRecord::Migration[8.1]
  # The original Lurie ActBlue form had incorrect tier config. A new form
  # (garryslistaction427) was published to fix it, but we can't take the old
  # one down without breaking any in-flight share links. Both forms now route
  # to the same Event via the alternate_form_slugs array.
  LURIE_EVENT_NAME = "a Fireside Chat in San Francisco with Mayor Lurie".freeze
  LURIE_ALTERNATE_SLUGS = %w[garryslistaction427].freeze

  def up
    add_column :events, :alternate_form_slugs, :string, array: true, default: [], null: false

    # Seed the Lurie event so deploy = done. Skip cleanly on fresh DBs.
    event = Event.find_by(name: LURIE_EVENT_NAME)
    if event
      event.update_columns(alternate_form_slugs: LURIE_ALTERNATE_SLUGS)
      say "Seeded Lurie event ##{event.id} with alternate slugs: #{LURIE_ALTERNATE_SLUGS.join(", ")}"
    else
      say "Skipped Lurie alternate-slug seed — event not present (expected on fresh DBs)"
    end
  end

  def down
    remove_column :events, :alternate_form_slugs
  end
end

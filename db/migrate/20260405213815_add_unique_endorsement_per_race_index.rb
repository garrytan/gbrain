class AddUniqueEndorsementPerRaceIndex < ActiveRecord::Migration[8.1]
  def change
    # gl_endorsement enum: endorsed = 0, not_endorsed = 1, no_position = 2
    # Only one candidate per race can be endorsed
    add_index :candidacies, :race_id,
      unique: true,
      where: "gl_endorsement = 0",
      name: "idx_one_endorsement_per_race"
  end
end

class AddDefaultAuthorAndEditorialFocusToNewsrooms < ActiveRecord::Migration[8.0]
  # Schema E: per-newsroom voice + editorial focus.
  #
  # default_author_id: FK -> User. The default author for posts generated in
  # this newsroom. PostPromptBuilder.resolve_author falls back to this when
  # no per-post author is set. Voice resolution flows through the author's
  # primary WritingVoice (managed in Odo).
  #
  # editorial_focus: JSONB. Per-newsroom worthiness rubric and tone guidance.
  # Schema:
  #   {
  #     audience_description: String,
  #     include_topics: [String],
  #     exclude_topics: [String],
  #     tone_notes: String,
  #     worthiness_threshold: String
  #   }
  #
  # Both columns are nullable. RA ships with default_author = null and a
  # placeholder editorial_focus until editorial direction is locked. GL is
  # seeded fully — default_author = Garry, editorial_focus ported from the
  # existing PostWorthinessEvaluator prompt.

  def change
    add_reference :newsrooms, :default_author,
                  foreign_key: { to_table: :users }, null: true
    add_column :newsrooms, :editorial_focus, :jsonb, default: {}, null: false
  end
end

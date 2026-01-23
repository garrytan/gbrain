class CreateUserPoliticalProfiles < ActiveRecord::Migration[8.0]
  def change
    create_table :user_political_profiles do |t|
      t.references :user, null: false, foreign_key: true, index: { unique: true }

      # Core narrative fields
      t.text :political_origin_story        # Why they got into politics
      t.text :garrys_list_motivation        # What drew them here
      t.text :political_goals               # Their goals as political actors

      # Structured positions (jsonb)
      t.jsonb :issue_positions, default: []      # [{issue, stance, reasoning, confidence}]
      t.jsonb :admired_politicians, default: []  # [{name, reasons, confidence}]
      t.jsonb :disliked_politicians, default: [] # [{name, reasons, confidence}]

      # Profile management
      t.text :profile_summary               # Claude-generated summary for context
      t.datetime :summary_updated_at
      t.integer :completeness_score, default: 0
      t.jsonb :questions_asked, default: []  # Track what we've asked

      t.timestamps
    end
  end
end

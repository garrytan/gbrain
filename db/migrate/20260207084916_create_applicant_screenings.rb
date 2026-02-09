class CreateApplicantScreenings < ActiveRecord::Migration[8.1]
  def change
    create_table :applicant_screenings do |t|
      t.references :user, null: false, foreign_key: true, index: false
      t.jsonb :profile_snapshot, default: {}
      t.integer :affinity_score
      t.text :affinity_reasoning
      t.jsonb :flags, default: []
      t.string :screening_status, default: "pending"
      t.jsonb :block_list_matches, default: []
      t.datetime :screened_at
      t.text :last_error

      t.timestamps
    end

    add_index :applicant_screenings, :user_id, unique: true
    add_index :applicant_screenings, :screening_status
  end
end

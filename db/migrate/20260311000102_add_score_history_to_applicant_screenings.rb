class AddScoreHistoryToApplicantScreenings < ActiveRecord::Migration[8.1]
  def change
    add_column :applicant_screenings, :score_history, :jsonb, default: []
  end
end

class AddWebSearchResultsToApplicantScreenings < ActiveRecord::Migration[8.1]
  def change
    add_column :applicant_screenings, :web_search_results, :jsonb
  end
end

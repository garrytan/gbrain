class AddStaticSubjectToGenericEmailRuns < ActiveRecord::Migration[8.0]
  def change
    add_column :generic_email_runs, :static_subject, :string, limit: 200
  end
end

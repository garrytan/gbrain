class AddEventToGenericEmailRuns < ActiveRecord::Migration[8.1]
  def change
    add_reference :generic_email_runs, :event,
      foreign_key: { on_delete: :nullify },
      null: true,
      index: true
  end
end

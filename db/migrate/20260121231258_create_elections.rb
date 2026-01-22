class CreateElections < ActiveRecord::Migration[8.1]
  def change
    create_table :elections do |t|
      t.date :date
      t.string :name
      t.string :jurisdiction
      t.date :registration_deadline
      t.date :early_voting_start

      t.timestamps
    end
  end
end

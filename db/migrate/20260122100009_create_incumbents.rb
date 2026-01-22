class CreateIncumbents < ActiveRecord::Migration[8.1]
  def change
    create_table :incumbents do |t|
      t.references :office, null: false, foreign_key: true
      t.references :district, foreign_key: true
      t.references :person, null: false, foreign_key: true
      t.date :term_start
      t.date :term_end
      t.boolean :appointed, default: false
      t.string :status  # active, resigned, recalled, term_ended
      t.text :departure_reason  # term_limited, running_for_other_office, resigned, etc.

      t.timestamps
    end

    add_index :incumbents, [:office_id, :district_id, :person_id, :term_start], unique: true, name: "index_incumbents_uniqueness"
  end
end

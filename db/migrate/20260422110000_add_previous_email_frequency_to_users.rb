class AddPreviousEmailFrequencyToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :previous_email_frequency, :string
  end
end

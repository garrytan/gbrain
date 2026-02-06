class RemoveVerificationStatusFromUsers < ActiveRecord::Migration[8.1]
  def change
    remove_column :users, :verification_status, :string, default: "unverified"
  end
end

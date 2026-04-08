class AddFailedStageToUserEmails < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  def change
    add_column :user_emails, :failed_stage, :string
    add_index :user_emails, :failed_stage, where: "status = 'failed'", algorithm: :concurrently
  end
end

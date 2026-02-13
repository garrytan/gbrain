class AddWebhookIdToEmailEvents < ActiveRecord::Migration[8.1]
  def change
    add_column :email_events, :webhook_id, :string
    add_index :email_events, :webhook_id, unique: true, where: "webhook_id IS NOT NULL", name: "idx_email_events_unique_webhook_id"
  end
end

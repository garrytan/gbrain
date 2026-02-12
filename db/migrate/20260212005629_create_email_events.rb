class CreateEmailEvents < ActiveRecord::Migration[8.1]
  def change
    create_table :email_events do |t|
      t.string :email_address, null: false
      t.string :event_type, null: false
      t.string :resend_email_id
      t.string :mailer_class
      t.string :subject
      t.string :clicked_url
      t.jsonb :payload, default: {}
      t.references :user, foreign_key: true

      t.timestamps
    end

    add_index :email_events, :email_address
    add_index :email_events, [:email_address, :event_type]
    add_index :email_events, :resend_email_id
    add_index :email_events, [:resend_email_id, :event_type]
  end
end

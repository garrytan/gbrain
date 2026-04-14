class AddTicketingToEventsAndInvitations < ActiveRecord::Migration[8.1]
  def change
    # Event-level ticketing config
    add_column :events, :ticketing_mode, :string, default: "free", null: false
    add_column :events, :actblue_form_url, :string

    # Per-invitation payment tracking
    add_column :event_invitations, :payment_status, :string, default: "unpaid", null: false
    add_column :event_invitations, :actblue_receipt_id, :string
    add_column :event_invitations, :actblue_tier_name, :string
    add_column :event_invitations, :paid_at, :datetime
    add_column :event_invitations, :amount_cents, :integer

    add_index :event_invitations, :actblue_receipt_id, unique: true, where: "actblue_receipt_id IS NOT NULL"
    add_index :events, :actblue_form_url, unique: true, where: "actblue_form_url IS NOT NULL"

    # DB-level constraints for defense in depth
    add_check_constraint :events, "ticketing_mode IN ('free', 'actblue')", name: "chk_events_ticketing_mode"
    add_check_constraint :event_invitations, "payment_status IN ('unpaid', 'paid', 'refunded')", name: "chk_event_invitations_payment_status"
    add_check_constraint :event_invitations, "amount_cents IS NULL OR amount_cents >= 0", name: "chk_event_invitations_amount_cents_non_negative"
  end
end

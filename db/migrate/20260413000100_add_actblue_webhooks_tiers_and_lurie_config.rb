class AddActblueWebhooksTiersAndLurieConfig < ActiveRecord::Migration[8.1]
  LURIE_EVENT_NAME = "a Fireside Chat in San Francisco with Mayor Lurie".freeze
  LURIE_FORM_URL   = "https://secure.actblue.com/donate/lurie-fireside-chat".freeze
  LURIE_FORM_SLUG  = "lurie-fireside-chat".freeze
  LURIE_TIERS = [
    { "name" => "Reserved Seat (GA)", "amount_cents" => 10000 },
    { "name" => "Standing Room Only", "amount_cents" => 5000 }
  ].freeze

  def up
    # ── events: slug + tiers ────────────────────────────────────────────────
    add_column :events, :actblue_form_slug, :string
    add_index :events, :actblue_form_slug, unique: true, where: "actblue_form_slug IS NOT NULL"
    add_column :events, :ticket_tiers, :jsonb, default: [], null: false

    # ── actblue_webhook_events: durable log of every incoming webhook ──────
    # receipt_id is indexed but NOT unique — this table is append-only and
    # must capture replays/retries. Payment idempotency lives on the unique
    # index over event_invitations.actblue_receipt_id (added in an earlier
    # migration).
    create_table :actblue_webhook_events do |t|
      t.references :event, foreign_key: true, null: true
      t.references :event_invitation, foreign_key: true, null: true
      t.string :match_status, null: false
      t.string :receipt_id
      t.string :donor_email
      t.string :donor_name
      t.integer :amount_cents
      t.jsonb :raw_payload, null: false, default: {}
      t.jsonb :request_headers, null: false, default: {}
      t.boolean :auth_ok, null: false, default: false
      t.datetime :received_at, null: false
      t.datetime :processed_at
      t.datetime :resolved_at
      t.bigint :resolved_by_id
      t.text :error_message
      t.timestamps
    end
    add_index :actblue_webhook_events, :received_at
    add_index :actblue_webhook_events, :match_status
    add_index :actblue_webhook_events, :receipt_id

    # ── Lurie event data config ─────────────────────────────────────────────
    # Skip if the Lurie event isn't in the DB yet (fresh dev DB, fresh CI DB).
    event = Event.find_by(name: LURIE_EVENT_NAME)
    if event
      event.update_columns(
        ticketing_mode:    "actblue",
        actblue_form_url:  LURIE_FORM_URL,
        actblue_form_slug: LURIE_FORM_SLUG,
        ticket_tiers:      LURIE_TIERS
      )
      say "Configured Lurie event ##{event.id} for ActBlue ticketing"
    else
      say "Skipped Lurie event config — event not present (expected on fresh DBs)"
    end
  end

  def down
    if (event = Event.find_by(name: LURIE_EVENT_NAME))
      event.update_columns(
        ticketing_mode:    "free",
        actblue_form_url:  nil,
        actblue_form_slug: nil,
        ticket_tiers:      []
      )
    end

    drop_table :actblue_webhook_events

    remove_column :events, :ticket_tiers
    remove_index :events, :actblue_form_slug
    remove_column :events, :actblue_form_slug
  end
end

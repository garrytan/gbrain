class AddCheckConstraintsToEventInvitationsReview < ActiveRecord::Migration[8.1]
  # Defense-in-depth for the review columns added in 20260414150400.
  # Model has inclusion/numericality validations; these constraints protect
  # against direct SQL writes that bypass the model (rails runner, raw
  # psql, migrations in other branches). Matches the convention already
  # in place for ticketing_mode, payment_status, and amount_cents.
  def change
    add_check_constraint :event_invitations,
      "review_reason IS NULL OR review_reason IN ('shadow_user', 'non_member', 'custom_amount', 'at_capacity', 'repeat_purchase')",
      name: "chk_event_invitations_review_reason"

    add_check_constraint :event_invitations,
      "seats >= 1 AND seats <= 100",
      name: "chk_event_invitations_seats_range"
  end
end

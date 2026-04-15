class AddReviewFieldsToEventInvitations < ActiveRecord::Migration[8.1]
  def change
    add_column :event_invitations, :seats, :integer, default: 1, null: false
    add_column :event_invitations, :needs_review, :boolean, default: false, null: false
    add_column :event_invitations, :review_reason, :string

    add_index :event_invitations, :needs_review,
              where: "needs_review = true",
              name: "index_event_invitations_on_needs_review_partial"
  end
end

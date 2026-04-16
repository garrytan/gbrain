# Audience-filter-based batch email run. May optionally attach an Event so the
# AI gets the full event context (name, date, venue, description) for
# personalization, and may target the event's invite list as its audience.
# Composes a list of blocks (one ai block + arbitrary text/image/cta/divider
# blocks) and renders via EmailBlockRenderer just like EventEmailRun.
class GenericEmailRun < ApplicationRecord
  # == Data Documentation ==
  # Generic batch email run. Recipient set is derived from `audience_filter`
  # (JSONB) by EmailRunRecipientResolver. Body is composed from `blocks` (JSONB)
  # by EmailBlockRenderer. Uses BatchRunLifecycle for status machine.
  #
  # == Status Lifecycle ==
  # pending | generating | ready_for_review | sending | sent | failed
  #
  # == Key Columns ==
  # name: string (admin label).
  # email_type: string (default "initial_invite").
  # status: string. One of pending | generating | ready_for_review | sending | sent | failed.
  # event_id: optional FK → Event. When present, the AI prompt gets full event
  #   context via EventEmailContextBuilder and the audience dropdown offers
  #   "Event invite list" as an option. on_delete: nullify so deleting an event
  #   does not destroy historical runs — the run survives without context.
  # audience_filter: jsonb. Keys: membership_status, exclude_press,
  #   exclude_unsubscribed, audience_choice, limit.
  # blocks: jsonb (array of block hashes). See EmailBlockable for shapes.

  include BatchRunLifecycle
  include EmailBlockable

  STATUSES = %w[pending generating ready_for_review sending sent failed].freeze
  EMAIL_TYPES = %w[initial_invite follow_up].freeze

  belongs_to :event, optional: true
  has_many :user_emails, dependent: :destroy

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }

  after_initialize :set_default_blocks, if: :new_record?

  private

  # Pass `event` (not nil) when attached so the shared default_blocks_for seeds
  # the cta block with the event's actblue_form_url — same behavior event runs
  # get for free.
  def set_default_blocks
    self.blocks = default_blocks_for(event) if blocks.blank?
  end
end

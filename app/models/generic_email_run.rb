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
  # static_subject: varchar(200), nullable. User-facing subject for static
  #   runs (no AI block) and fallback when AI generation fails. NEVER use
  #   `name` (admin-only label) as a subject source.

  include BatchRunLifecycle
  include EmailBlockable

  STATUSES = %w[pending generating ready_for_review sending sent failed].freeze
  EMAIL_TYPES = %w[initial_invite follow_up you_should_meet save_the_date waitlist_invite].freeze
  STATIC_SUBJECT_MAX = 200

  # Email types whose recipient selection is implicit in the email_type
  # itself (always against the attached event) rather than driven by
  # `audience_filter.audience_choice`. EmailRunRecipientResolver dispatches
  # on email_type for these and applies type-specific already-sent
  # exclusion. Membership_status in audience_filter still narrows where
  # it makes sense (save_the_date / waitlist_invite).
  #
  # initial_invite + follow_up are NOT in this list — on GenericEmailRun
  # they're labels only; admins use audience_filter to pick recipients
  # (typically audience_choice: "event_invite_list"). This keeps the
  # existing v1.30.x behavior intact.
  EVENT_TYPED_EMAIL_TYPES = %w[you_should_meet save_the_date waitlist_invite].freeze

  belongs_to :event, optional: true
  has_many :user_emails, dependent: :destroy

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }
  validates :static_subject, length: { maximum: STATIC_SUBJECT_MAX }, allow_blank: true
  # Server-side enforcement that event-typed runs require an attached event.
  # Without this, a crafted POST to admin/generic_email_runs#create with
  # email_type=save_the_date and no event_id falls through to membership-
  # filter resolution and becomes a system-wide blast labeled as an event
  # email. Client-side checks in the modal are not security checks.
  validates :event, presence: true, if: -> { email_type.in?(EVENT_TYPED_EMAIL_TYPES) }

  after_initialize :set_default_blocks, if: :new_record?

  # True when the admin has removed every AI block from the builder. In that
  # case the writer service skips the LLM and the sent subject must come from
  # `static_subject` — the run `name` is admin-only and never reaches users.
  def static_run?
    Array(blocks).none? { |b| b["type"] == "ai" }
  end

  # Re-renders the reviewer page header (run name + counts) to any admin
  # currently subscribed via `turbo_stream_from @run`. Called explicitly after
  # mutations that change counters — the counters are bumped via
  # `increment_counter` which bypasses AR callbacks, so we can't hook this
  # in as an after_commit.
  def broadcast_header_refresh
    Turbo::StreamsChannel.broadcast_replace_to(
      self,
      target: "generic_run_header",
      partial: "admin/generic_email_runs/header",
      locals: { run: reload }
    )
  rescue => e
    Rails.logger.warn("[GenericEmailRun#broadcast_header_refresh] #{e.class}: #{e.message}")
  end

  private

  # Pass `event` (not nil) when attached so the shared default_blocks_for seeds
  # the cta block with the event's actblue_form_url — same behavior event runs
  # get for free.
  def set_default_blocks
    self.blocks = default_blocks_for(event) if blocks.blank?
  end
end

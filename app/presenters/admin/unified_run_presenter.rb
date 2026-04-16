# Wraps DigestRun, EventEmailRun, or GenericEmailRun into a uniform interface
# for the unified Email Runs index view. Normalizes type labels, subtype
# context, progress text, and path helpers across all three run types.
class Admin::UnifiedRunPresenter
  attr_reader :record

  delegate :id, :status, :total_count, :generated_count, :skipped_count,
           :approved_count, :sent_count, :created_at, :deleted_at,
           :generation_progress, :generation_complete?, to: :record

  def initialize(record)
    @record = record
  end

  def type
    for_type("digest", "event_email", "generic_email")
  end

  def type_label
    for_type("Digest", -> { email_type_label }, "Generic Email")
  end

  def subtype_label
    for_type(
      -> { record.frequency&.capitalize },
      -> { record.event&.name || "Deleted Event" },
      -> { record.event ? "#{record.event.name} · via Generic" : record.name }
    )
  end

  def triggered_by
    record.respond_to?(:triggered_by) ? record.triggered_by : nil
  end

  def failed_count
    record.respond_to?(:failed_count) ? record.failed_count : 0
  end

  def error_message
    record.respond_to?(:error_message) ? record.error_message : nil
  end

  def review_path(helpers)
    for_type(
      -> { helpers.admin_digest_path(record) },
      -> { record.event ? helpers.admin_event_email_run_path(record.event, record) : nil },
      -> { helpers.review_admin_generic_email_run_path(record) }
    )
  end

  def archive_path(helpers)
    for_type(
      -> { helpers.archive_admin_digest_path(record) },
      -> { record.event ? helpers.archive_admin_event_email_run_path(record.event, record) : nil },
      nil
    )
  end

  def restore_path(helpers)
    for_type(
      -> { helpers.restore_admin_digest_path(record) },
      -> { record.event ? helpers.restore_admin_event_email_run_path(record.event, record) : nil },
      nil
    )
  end

  def regenerate_path(helpers)
    for_type(
      -> { helpers.regenerate_admin_digest_path(record) },
      -> { record.event ? helpers.regenerate_admin_event_email_run_path(record.event, record) : nil },
      -> { helpers.regenerate_admin_generic_email_run_path(record) }
    )
  end

  def auto_send_scheduled?
    false # Cron disabled — digests are sent manually after review
  end

  def event_admin_path(helpers)
    for_type(
      nil,
      -> { record.event ? helpers.admin_event_path(record.event) : nil },
      -> { record.event ? helpers.admin_event_path(record.event) : nil }
    )
  end

  private

  # Dispatch by record type. Accepts raw values or lambdas (for lazy evaluation
  # when the value would call methods that don't exist on the other type).
  def for_type(digest_val, event_email_val, generic_email_val = nil)
    result = case record
    when DigestRun        then digest_val
    when EventEmailRun    then event_email_val
    when GenericEmailRun  then generic_email_val
    else raise ArgumentError, "Unknown run type: #{record.class}"
    end
    result.respond_to?(:call) ? result.call : result
  end

  def email_type_label
    labels = {
      "initial_invite" => "Initial Invite",
      "follow_up" => "Follow-up",
      "you_should_meet" => "You Should Meet",
      "save_the_date" => "Save the Date"
    }
    labels[record.email_type] || record.email_type&.titleize || "Event Email"
  end
end

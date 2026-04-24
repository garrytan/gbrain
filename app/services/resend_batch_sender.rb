# Sends emails in batch via Resend::Batch.send() API.
#
# Chunks emails into groups of 100 (Resend max), sends each chunk
# as a single API call, and handles rate limits + partial failures.
#
# Retry flow (per chunk):
#   attempt=1 → Resend::Batch.send()
#     success  → process_permissive_response!
#     transient error (rate limit, 500, timeout)
#       → sleep(2s) → attempt=2 → retry
#         → sleep(4s) → attempt=3 → retry
#           → still failing → mark_chunk_failed!
#
# Usage:
#   sender = ResendBatchSender.new
#   results = sender.send_batch!(emails,
#     mailer_method: ->(email) { UserMailer.welcome(email) },
#     on_sent: ->(email) { ... }  # optional per-email callback
#   )
#   # => { sent: 95, failed: 5, skipped: 0, errors: [...] }
#
class ResendBatchSender
  CHUNK_SIZE = 100
  CHUNK_DELAY = 0.6 # seconds between API calls (Resend limit: 2 req/s)
  MAX_CHUNK_RETRIES = 3
  RETRY_BASE_DELAY = 2 # seconds, exponential: 2s, 4s, 8s

  TRANSIENT_ERRORS = [
    Resend::Error::RateLimitExceededError,
    Resend::Error::InternalServerError
  ].freeze

  # Reset failed emails to approved and re-send via batch.
  # DRY helper used by digests#retry_failed and inbox#retry_failed.
  #
  # @param scope [ActiveRecord::Relation] failed emails to retry
  # @param mailer_method [Proc] ->(email) { SomeMailer.action(email) }
  # @param on_sent [Proc|nil] optional per-email callback
  # @return [Hash] { sent:, failed:, skipped:, errors: [] }
  def self.retry_failed!(scope, mailer_method:, on_sent: nil)
    # Only retry emails that failed during sending (have content).
    # NULL failed_stage (legacy rows) and "generation" failures are excluded.
    sendable_scope = scope.where(failed_stage: "sending")
    ids = sendable_scope.pluck(:id)
    return { sent: 0, failed: 0, skipped: 0, errors: [] } if ids.empty?

    UserEmail.where(id: ids, failed_stage: "sending")
      .update_all("previous_error_message = error_message, status = 'approved', error_message = NULL, retry_count = 0, failed_stage = NULL, updated_at = NOW()")
    new.send_batch!(UserEmail.where(id: ids), mailer_method: mailer_method, on_sent: on_sent)
  end

  # @param emails [ActiveRecord::Relation|Array<UserEmail>] emails to send
  # @param mailer_method [Proc] ->(email) { SomeMailer.action(email) } returns a Mail::Message
  # @param on_sent [Proc|nil] optional callback called for each successfully sent email
  # @return [Hash] { sent:, failed:, skipped:, errors: [] }
  def send_batch!(emails, mailer_method:, on_sent: nil)
    email_list = emails.to_a
    sendable = filter_emails(email_list)
    results = { sent: 0, failed: 0, skipped: email_list.size - sendable.size, errors: [] }
    return results if sendable.empty?

    # Atomically claim emails approved -> sending. UPDATE...RETURNING
    # guarantees we only get back the IDs THIS caller transitioned.
    # A concurrent caller gets rows=0 for those same IDs.
    sendable_ids = sendable.map(&:id)
    claimed_ids = claim_emails_for_sending!(sendable_ids)
    unclaimed_count = sendable.size - claimed_ids.size
    results[:skipped] += unclaimed_count
    results[:unclaimed] = unclaimed_count
    sendable = sendable.select { |e| claimed_ids.include?(e.id) }
    return results if sendable.empty?

    # In development, Resend::Batch.send is shimmed by ResendRobot.
    # send_individually! is a fallback for non-Resend delivery methods (e.g. :test).
    unless use_resend_batch?
      return send_individually!(sendable, mailer_method, results, on_sent)
    end

    rendered = render_all(sendable, mailer_method)

    rendered.each_slice(CHUNK_SIZE).with_index do |chunk, chunk_idx|
      sleep(CHUNK_DELAY) if chunk_idx > 0
      send_chunk!(chunk, chunk_idx, results, on_sent)
    end

    results
  end

  private

  # Atomically transition approved -> sending and return claimed IDs.
  # Uses UPDATE...RETURNING so only one concurrent caller wins each email.
  def claim_emails_for_sending!(email_ids)
    return Set.new if email_ids.empty?

    result = ActiveRecord::Base.connection.execute(
      UserEmail.sanitize_sql_array([
        "UPDATE user_emails SET status = 'sending', updated_at = NOW() " \
        "WHERE id IN (?) AND status = 'approved' RETURNING id",
        email_ids
      ])
    )
    Set.new(result.map { |row| row["id"] })
  end

  def use_resend_batch?
    ActionMailer::Base.delivery_method == :resend
  end

  # Fall back to individual deliver_now calls (for development with Resend Robot, etc.)
  def send_individually!(emails, mailer_method, results, on_sent)
    emails.each do |email|
      message = mailer_method.call(email).deliver_now
      resend_id = message.message_id&.delete("<>")
      email.update!(sent_message_id: resend_id, status: "sent", sent_at: Time.current)
      on_sent&.call(email)
      results[:sent] += 1
    rescue => e
      stage = e.is_a?(ArgumentError) && e.message.include?("body is blank") ? "generation" : "sending"
      Rails.logger.error("[ResendBatchSender] Failed to send email ##{email.id}: #{e.class}: #{e.message}")
      email.update!(status: "failed", failed_stage: stage, error_message: "#{e.class}: #{e.message}".truncate(500))
      results[:failed] += 1
    end
    results
  end

  # Filter out bounced recipients and blocked users.
  # Marks skipped emails as "skipped" so they don't reappear as queued forever.
  def filter_emails(emails)
    addresses = emails.filter_map { |e| e.user&.email_address }
    bounced = EmailEvent.currently_bounced_emails(addresses)

    emails.select do |email|
      # An email is sendable if it has either a frozen blocks snapshot
      # (post-approval GenericEmailRun path — mailer reads these directly)
      # OR a per-recipient body (legacy rows / other email types).
      # Neither = nothing to render = fail fast.
      if email.blocks.blank? && email.body.blank?
        email.update!(status: "failed", failed_stage: "generation",
                      error_message: "Cannot send: no email body")
        next false
      end
      addr = email.user&.email_address
      unless addr
        email.update!(status: "skipped", error_message: "No email address")
        next false
      end
      if bounced.include?(addr.strip.downcase)
        email.update!(status: "bounced", error_message: "Recipient address bounced")
        next false
      end
      if email.user.respond_to?(:blocked?) && email.user.blocked?
        email.update!(status: "skipped", error_message: "User is blocked")
        next false
      end
      true
    end
  end

  # Render all emails via ActionMailer and extract Resend API params.
  # IMPORTANT: Create a fresh Resend::Mailer per email. The gem memoizes
  # @unignored_headers on the instance (resend v1.0.0, mailer.rb:237),
  # so reusing one instance caches stale header fields from email #1
  # and loses per-email headers like List-Unsubscribe on emails #2+.
  def render_all(emails, mailer_method)
    emails.filter_map do |email|
      mail_message = mailer_method.call(email)
      resend_mailer = Resend::Mailer.new({})
      params = resend_mailer.build_resend_params(mail_message)
      apply_staging_redirect!(params)
      { email: email, params: params, mail_message: mail_message }
    rescue => e
      stage = e.is_a?(ArgumentError) && e.message.include?("body is blank") ? "generation" : "sending"
      Rails.logger.error("[ResendBatchSender] Failed to render email ##{email.id}: #{e.class}: #{e.message}")
      email.update!(status: "failed", failed_stage: stage, error_message: "Render error: #{e.class}: #{e.message}".truncate(500))
      nil
    end
  end

  def send_chunk!(chunk, chunk_idx, results, on_sent)
    attempt = 0
    params = chunk.map { |item| item[:params] }

    loop do
      attempt += 1
      response = Resend::Batch.send(params, options: { batch_validation: "permissive" })
      process_permissive_response!(chunk, response, results, on_sent)
      return
    rescue *TRANSIENT_ERRORS => e
      if attempt < MAX_CHUNK_RETRIES
        delay = RETRY_BASE_DELAY * (2**(attempt - 1)) # 2s, 4s, 8s
        # Use Resend's retry-after header if available and longer
        if e.respond_to?(:retry_after) && e.retry_after.is_a?(Integer) && e.retry_after > delay
          delay = e.retry_after
        end
        Rails.logger.warn("[ResendBatchSender] Chunk #{chunk_idx} attempt #{attempt} failed (#{e.class}), retrying in #{delay}s...")
        sleep(delay)
      else
        Rails.logger.error("[ResendBatchSender] Chunk #{chunk_idx} failed after #{MAX_CHUNK_RETRIES} attempts: #{e.class}: #{e.message}")
        mark_chunk_failed!(chunk, e, results)
        results[:errors] << { chunk: chunk_idx, error: "#{e.class}: #{e.message}" }
        return
      end
    rescue => e
      Rails.logger.error("[ResendBatchSender] Chunk #{chunk_idx} non-transient error: #{e.class}: #{e.message}")
      mark_chunk_failed!(chunk, e, results)
      results[:errors] << { chunk: chunk_idx, error: "#{e.class}: #{e.message}" }
      return
    end
  end

  def process_permissive_response!(chunk, response, results, on_sent)
    error_indices = Set.new((response[:errors] || []).map { |e| e[:index] })
    success_indices = (0...chunk.size).reject { |i| error_indices.include?(i) }

    # Map success IDs to emails — guard against data array being shorter than expected
    data = response[:data] || []
    if data.length < success_indices.length
      Rails.logger.warn("[ResendBatchSender] Response data array (#{data.length}) shorter than success count (#{success_indices.length}) — some emails will lack sent_message_id")
    end

    success_indices.each_with_index do |input_idx, data_idx|
      email = chunk[input_idx][:email]
      resend_id = data_idx < data.length ? data[data_idx]&.dig(:id) : nil
      email.update!(sent_message_id: resend_id, status: "sent", sent_at: Time.current)
      on_sent&.call(email)
      results[:sent] += 1
    end

    # Mark failures from validation errors
    (response[:errors] || []).each do |err|
      idx = err[:index]
      next unless idx && idx < chunk.size
      email = chunk[idx][:email]
      email.update!(status: "failed", failed_stage: "sending", error_message: "Batch validation: #{err[:message]}".truncate(500))
      results[:failed] += 1
    end
  end

  def apply_staging_redirect!(params)
    return unless Rails.env.staging?

    original_to = params[:to]
    params[:to] = [StagingRedirectInterceptor::STAGING_RECIPIENT]
    params[:subject] = "[STAGING] #{params[:subject]}"
    Rails.logger.info("[ResendBatchSender] Staging redirect: #{original_to} -> #{StagingRedirectInterceptor::STAGING_RECIPIENT}")
  end

  def mark_chunk_failed!(chunk, error, results)
    chunk.each do |item|
      item[:email].update!(status: "failed", failed_stage: "sending", error_message: "#{error.class}: #{error.message}".truncate(500))
      results[:failed] += 1
    end
  end
end

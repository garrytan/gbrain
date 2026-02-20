# Sends emails in batch via Resend::Batch.send() API.
#
# Chunks emails into groups of 100 (Resend max), sends each chunk
# as a single API call, and handles rate limits + partial failures.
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

  # @param emails [ActiveRecord::Relation|Array<UserEmail>] emails to send
  # @param mailer_method [Proc] ->(email) { SomeMailer.action(email) } returns a Mail::Message
  # @param on_sent [Proc|nil] optional callback called for each successfully sent email
  # @return [Hash] { sent:, failed:, skipped:, errors: [] }
  def send_batch!(emails, mailer_method:, on_sent: nil)
    email_list = emails.to_a
    sendable = filter_emails(email_list)
    results = { sent: 0, failed: 0, skipped: email_list.size - sendable.size, errors: [] }
    return results if sendable.empty?

    # In development without RESEND_IN_DEV, fall back to deliver_now per email
    # so letter_opener (or whatever delivery method is configured) works.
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

  def use_resend_batch?
    ActionMailer::Base.delivery_method == :resend
  end

  # Fall back to individual deliver_now calls (for development with letter_opener, etc.)
  def send_individually!(emails, mailer_method, results, on_sent)
    emails.each do |email|
      message = mailer_method.call(email).deliver_now
      resend_id = message.message_id&.delete("<>")
      email.update!(sent_message_id: resend_id, status: "sent", sent_at: Time.current)
      on_sent&.call(email)
      results[:sent] += 1
    rescue => e
      Rails.logger.error("[ResendBatchSender] Failed to send email ##{email.id}: #{e.class}: #{e.message}")
      email.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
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

  # Render all emails via ActionMailer and extract Resend API params
  def render_all(emails, mailer_method)
    resend_mailer = Resend::Mailer.new({})

    emails.filter_map do |email|
      mail_message = mailer_method.call(email)
      params = resend_mailer.build_resend_params(mail_message)
      { email: email, params: params, mail_message: mail_message }
    rescue => e
      Rails.logger.error("[ResendBatchSender] Failed to render email ##{email.id}: #{e.class}: #{e.message}")
      email.update!(status: "failed", error_message: "Render error: #{e.class}: #{e.message}".truncate(500))
      nil
    end
  end

  def send_chunk!(chunk, chunk_idx, results, on_sent)
    params = chunk.map { |item| item[:params] }
    response = Resend::Batch.send(params, options: { batch_validation: "permissive" })
    process_permissive_response!(chunk, response, results, on_sent)
  rescue Resend::Error::RateLimitExceededError => e
    wait = (e.retry_after.is_a?(Integer) && e.retry_after > 0) ? e.retry_after : 2
    Rails.logger.warn("[ResendBatchSender] Rate limited on chunk #{chunk_idx}, waiting #{wait}s...")
    sleep(wait)
    retry_chunk!(chunk, chunk_idx, results, on_sent)
  rescue => e
    Rails.logger.error("[ResendBatchSender] Chunk #{chunk_idx} failed: #{e.class}: #{e.message}")
    mark_chunk_failed!(chunk, e, results)
    results[:errors] << { chunk: chunk_idx, error: "#{e.class}: #{e.message}" }
  end

  def retry_chunk!(chunk, chunk_idx, results, on_sent)
    params = chunk.map { |item| item[:params] }
    response = Resend::Batch.send(params, options: { batch_validation: "permissive" })
    process_permissive_response!(chunk, response, results, on_sent)
  rescue => e
    Rails.logger.error("[ResendBatchSender] Retry of chunk #{chunk_idx} also failed: #{e.class}")
    mark_chunk_failed!(chunk, e, results)
    results[:errors] << { chunk: chunk_idx, error: "#{e.class}: #{e.message}" }
  end

  def process_permissive_response!(chunk, response, results, on_sent)
    error_indices = Set.new((response[:errors] || []).map { |e| e[:index] })
    success_indices = (0...chunk.size).reject { |i| error_indices.include?(i) }

    # Map success IDs to emails
    data = response[:data] || []
    success_indices.each_with_index do |input_idx, data_idx|
      email = chunk[input_idx][:email]
      resend_id = data[data_idx]&.dig(:id)
      email.update!(sent_message_id: resend_id, status: "sent", sent_at: Time.current)
      on_sent&.call(email)
      results[:sent] += 1
    end

    # Mark failures from validation errors
    (response[:errors] || []).each do |err|
      email = chunk[err[:index]][:email]
      email.update!(status: "failed", error_message: "Batch validation: #{err[:message]}".truncate(500))
      results[:failed] += 1
    end
  end

  def mark_chunk_failed!(chunk, error, results)
    chunk.each do |item|
      item[:email].update!(status: "failed", error_message: "#{error.class}: #{error.message}".truncate(500))
      results[:failed] += 1
    end
  end
end

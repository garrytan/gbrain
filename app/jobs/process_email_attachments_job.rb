# Downloads inbound email attachments from Resend, re-hosts on S3,
# and runs OCR on images via Claude Vision.
#
# Pipeline:
#   ┌──────────────────────────────────────────────────────┐
#   │ For each pending EmailAttachment:                    │
#   │   1. Resend API → download_url + size               │
#   │   2. Skip if >25MB                                  │
#   │   3. Download → ActiveStorage (inbox_attachments/)   │
#   │   4. If image → MediaTextExtractor.analyze_image     │
#   │   5. Mark complete                                   │
#   └──────────────────────┬───────────────────────────────┘
#                          │
#                          ▼
#   ProcessUserReplyJob (memory extraction → AI response)
#
class ProcessEmailAttachmentsJob < ApplicationJob
  self.priority = Priority::Pipeline

  MAX_ATTACHMENT_SIZE = 25.megabytes

  def perform(user_reply_id)
    reply = UserReply.find_by(id: user_reply_id)
    return unless reply

    attachments = reply.email_attachments.needs_processing
    return chain_to_reply_processing(reply) if attachments.empty?

    Rails.logger.info "[ProcessEmailAttachmentsJob] Processing #{attachments.count} attachments for UserReply##{user_reply_id}"

    attachments.each do |attachment|
      process_attachment(attachment, reply.resend_email_id)
    end

    Rails.logger.info "[ProcessEmailAttachmentsJob] Completed attachments for UserReply##{user_reply_id}"
    chain_to_reply_processing(reply)
  rescue => e
    Rails.logger.error "[ProcessEmailAttachmentsJob] #{user_reply_id}: #{e.class} - #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
    # Still chain to reply processing — partial attachment data is better than blocking the response
    chain_to_reply_processing(reply) if reply
  end

  private

  def process_attachment(attachment, resend_email_id)
    return unless attachment.retriable?

    attachment.mark_downloading!

    # Fetch attachment metadata from Resend (includes download_url)
    resend_data = Resend::Emails::Receiving::Attachments.get(
      id: attachment.resend_attachment_id,
      email_id: resend_email_id
    )

    # Check size before downloading
    size = resend_data["size"] || resend_data[:size]
    if size && size > MAX_ATTACHMENT_SIZE
      Rails.logger.warn "[ProcessEmailAttachmentsJob] Skipping attachment #{attachment.id}: #{size} bytes exceeds #{MAX_ATTACHMENT_SIZE} limit"
      attachment.mark_complete! # Not an error — intentional skip
      return
    end

    # Download the file
    download_url = resend_data["download_url"] || resend_data[:download_url]
    raise "No download_url returned from Resend for attachment #{attachment.resend_attachment_id}" unless download_url

    file_data = download_file(download_url)

    # Attach to S3 under inbox_attachments/ prefix
    attachment.file.attach(
      io: StringIO.new(file_data),
      filename: attachment.filename,
      content_type: attachment.content_type,
      key: "inbox_attachments/#{SecureRandom.base36(28)}"
    )

    attachment.update!(byte_size: file_data.bytesize)

    # OCR for images
    if attachment.image?
      attachment.mark_processing!
      result = MediaTextExtractor.analyze_image(file_data, attachment.content_type)
      attachment.update!(
        visual_description: result[:visual_description],
        extracted_text: result[:extracted_text]
      )
    end

    attachment.mark_complete!
    Rails.logger.info "[ProcessEmailAttachmentsJob] Completed attachment #{attachment.id}: #{attachment.filename}"
  rescue => e
    Rails.logger.error "[ProcessEmailAttachmentsJob] Attachment #{attachment.id}: #{e.class} - #{e.message}"
    attachment.mark_error!(e)
  end

  def download_file(url)
    uri = URI.parse(url)
    response = http_get(uri)

    case response
    when Net::HTTPSuccess
      response.body
    when Net::HTTPRedirection
      redirect_uri = URI.parse(response["location"])
      http_get(redirect_uri).body
    else
      raise "HTTP #{response.code} downloading attachment from #{uri.host}"
    end
  end

  def http_get(uri)
    Net::HTTP.start(
      uri.host, uri.port,
      use_ssl: uri.scheme == "https",
      open_timeout: 10,
      read_timeout: 30,
      write_timeout: 30
    ) do |http|
      http.request(Net::HTTP::Get.new(uri))
    end
  end

  def chain_to_reply_processing(reply)
    return unless reply.user.present?
    ProcessUserReplyJob.perform_later(reply.id)
  end
end

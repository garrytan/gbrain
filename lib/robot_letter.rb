# frozen_string_literal: true

require "fileutils"
require "json"
require "securerandom"
require "net/http"

# Resend Robot — dev-mode Resend API shim
#
# Intercepts outbound email (Resend::Emails.send) and stores as JSON.
# Simulates inbound email by POSTing to the real webhook endpoint.
# Production code runs unchanged — same pipeline in dev and prod.
#
#   OUTBOUND FLOW
#
#   Mailer.deliver!
#     → Resend::Mailer#deliver!
#       → Resend::Emails.send (shimmed)
#         → RobotLetter.store_outbound
#           → tmp/robot_letter/outbound/{timestamp}_{id}.json
#
#   INBOUND FLOW
#
#   RobotLetter.simulate_inbound(from:, to:, subject:, body:)
#     → store_inbound (JSON to tmp/robot_letter/inbound/)
#     → POST /webhooks/resend { type: "email.received" }
#       → ResendWebhooksController (UNCHANGED)
#         → Receiving.get (shimmed → returns stored JSON)
#         → handle_inbound_email (PRODUCTION CODE)
#           → UserReply.create! → InboundEmailHandler
#
module RobotLetter
  OUTBOUND_DIR = "tmp/robot_letter/outbound"
  INBOUND_DIR  = "tmp/robot_letter/inbound"

  class << self
    # Override base directory (used in tests to isolate per-worker).
    attr_writer :base_dir

    # Store an outbound email. Called by the shim replacing Resend::Emails.send.
    # Returns a hash matching Resend API response format (symbol keys).
    def store_outbound(params)
      ensure_dir(outbound_dir)
      id = "rl_#{SecureRandom.hex(8)}"
      timestamp = Time.current.strftime("%Y%m%d_%H%M%S")

      email_data = {
        id: id,
        sent_at: Time.current.iso8601,
        from: params[:from],
        to: Array(params[:to]),
        cc: params[:cc],
        bcc: params[:bcc],
        reply_to: Array(params[:reply_to]),
        subject: params[:subject],
        html: params[:html],
        text: params[:text],
        tags: params[:tags],
        headers: params[:headers]
      }

      path = outbound_dir.join("#{timestamp}_#{id}.json")
      File.write(path, JSON.pretty_generate(email_data))

      Rails.logger.info("[RobotLetter] Stored outbound #{id} → #{Array(params[:to]).join(", ")} | #{params[:subject]}")

      open_in_browser(id) unless ENV["OPEN_EMAILS"] == "0" || Rails.env.test?

      { id: id }
    end

    # Store an inbound email for later retrieval by the shimmed Receiving.get.
    def store_inbound(email_id, data)
      ensure_dir(inbound_dir)
      path = inbound_dir.join("#{email_id}.json")
      File.write(path, JSON.pretty_generate(data))
      Rails.logger.info("[RobotLetter] Stored inbound #{email_id}")
    end

    # Fetch a stored inbound email. Called by the shim replacing Receiving.get.
    def fetch_inbound(email_id)
      return nil unless email_id.to_s.match?(/\Arl_inbound_[0-9a-f]+\z/)
      path = inbound_dir.join("#{email_id}.json")
      return nil unless path.exist?

      JSON.parse(File.read(path), symbolize_names: true)
    end

    # List outbound emails, newest first. Only parses the first `limit` files.
    def list_outbound(limit: 20)
      ensure_dir(outbound_dir)
      files = Dir.glob(outbound_dir.join("*.json")).sort.reverse.first(limit)
      files.map { |f| JSON.parse(File.read(f), symbolize_names: true) }
    end

    # Find a single outbound email by its rl_xxx ID.
    def find_outbound(id)
      return nil unless id.to_s.match?(/\Arl_[0-9a-f]+\z/)
      ensure_dir(outbound_dir)
      pattern = outbound_dir.join("*_#{id}.json")
      file = Dir.glob(pattern).first
      return nil unless file

      JSON.parse(File.read(file), symbolize_names: true)
    end

    # Most recent outbound email.
    def last_outbound
      list_outbound(limit: 1).first
    end

    # Simulate receiving an inbound email through the real webhook pipeline.
    #
    # 1. Stores email body in inbound dir
    # 2. POSTs to localhost webhook endpoint
    # 3. Controller fetches via shimmed Receiving.get
    # 4. Production handle_inbound_email runs unchanged
    def simulate_inbound(from:, to: nil, subject: "Simulated inbound", body: "Test reply body")
      email_id = "rl_inbound_#{SecureRandom.hex(8)}"

      # Auto-generate reply-domain address if `to` doesn't match.
      # The webhook controller checks AppConstants.reply_domain and silently
      # drops emails that don't match — this prevents that.
      reply_domain = AppConstants.reply_domain
      to = ensure_reply_domain(to, reply_domain)

      # Store full email content (shimmed Receiving.get will return this)
      inbound_data = {
        id: email_id,
        from: from,
        to: Array(to),
        subject: subject,
        text: body,
        html: nil,
        created_at: Time.current.iso8601
      }
      store_inbound(email_id, inbound_data)

      # POST to the real webhook endpoint
      webhook_payload = {
        type: "email.received",
        data: {
          email_id: email_id,
          from: from,
          to: Array(to),
          subject: subject,
          text: body
        }
      }

      port = dev_port
      uri = URI("http://localhost:#{port}/webhooks/resend")

      begin
        response = Net::HTTP.post(uri, webhook_payload.to_json, "Content-Type" => "application/json")
        Rails.logger.info("[RobotLetter] POSTed inbound webhook → #{response.code}")
      rescue Errno::ECONNREFUSED
        Rails.logger.error("[RobotLetter] Dev server not running on port #{port}. Start with `bin/dev` first.")
        raise "Dev server not running on port #{port}. Start with `bin/dev` first."
      end

      email_id
    end

    # Remove all stored emails.
    def clear!
      FileUtils.rm_rf(outbound_dir)
      FileUtils.rm_rf(inbound_dir)
      Rails.logger.info("[RobotLetter] Cleared all stored emails")
    end

    private

    def outbound_dir
      (@base_dir || Rails.root).join(OUTBOUND_DIR)
    end

    def inbound_dir
      (@base_dir || Rails.root).join(INBOUND_DIR)
    end

    def ensure_dir(dir)
      FileUtils.mkdir_p(dir)
    end

    def dev_port
      Rails.application.config.action_mailer.default_url_options&.dig(:port) || 3000
    end

    # Ensure the `to` address includes the reply domain.
    # If not, generate a cold-inbound address on the reply domain.
    def ensure_reply_domain(to, reply_domain)
      return "cold-#{SecureRandom.hex(4)}@#{reply_domain}" if to.blank?

      addresses = Array(to)
      if addresses.any? { |addr| addr.to_s.include?("@#{reply_domain}") }
        to
      else
        # Prepend a reply-domain address so the webhook controller accepts it
        ["cold-#{SecureRandom.hex(4)}@#{reply_domain}"] + addresses
      end
    end

    def open_in_browser(id)
      port = dev_port
      url = "http://localhost:#{port}/dev/email/#{id}"
      system("open", url)
    rescue => e
      Rails.logger.warn("[RobotLetter] Could not open browser: #{e.message}")
    end
  end
end

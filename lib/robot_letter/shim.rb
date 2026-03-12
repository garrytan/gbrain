# frozen_string_literal: true

# Monkey-patches Resend gem classes in development so production code
# runs unchanged against RobotLetter's local file store.
#
#   SHIMMED METHODS
#
#   Resend::Emails.send       → RobotLetter.store_outbound
#   Resend::Batch.send        → store each email individually
#   Resend::Emails::Receiving.get → RobotLetter.fetch_inbound
#   Resend::Emails::Receiving::Attachments.get → stub
#   Resend::Webhooks.verify   → no-op, return true
#
module RobotLetter
  module Shim
    class << self
      def install!
        shim_emails_send
        shim_batch_send
        shim_receiving_get
        shim_attachments_get
        shim_webhooks_verify

        Rails.logger.info("[RobotLetter] Shim installed — Resend API calls intercepted in dev")
      end

      private

      def shim_emails_send
        Resend::Emails.define_singleton_method(:send) do |params, options: {}|
          RobotLetter.store_outbound(params)
        end
      end

      def shim_batch_send
        Resend::Batch.define_singleton_method(:send) do |params = [], options: {}|
          results = Array(params).map { |p| RobotLetter.store_outbound(p) }
          { data: results }
        end
      end

      def shim_receiving_get
        Resend::Emails::Receiving.define_singleton_method(:get) do |email_id = ""|
          data = RobotLetter.fetch_inbound(email_id)
          Rails.logger.info("[RobotLetter] Intercepted Receiving.get(#{email_id}) → #{data ? "found" : "nil"}")
          data
        end
      end

      def shim_attachments_get
        Resend::Emails::Receiving::Attachments.define_singleton_method(:get) do |params = {}|
          Rails.logger.info("[RobotLetter] Intercepted Attachments.get(#{params[:id]}) → stub")
          { id: params[:id], email_id: params[:email_id], filename: "stub.txt", content: "" }
        end
      end

      def shim_webhooks_verify
        Resend::Webhooks.define_singleton_method(:verify) do |params = {}|
          Rails.logger.info("[RobotLetter] Intercepted Webhooks.verify → true (dev bypass)")
          true
        end
      end
    end
  end
end

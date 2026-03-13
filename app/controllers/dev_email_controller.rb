# frozen_string_literal: true

# Dev-only email UI — no auth required.
# Browse outbound emails, preview HTML, simulate replies through the real
# webhook pipeline. Route constraint ensures this never exists in production.
class DevEmailController < ApplicationController
  skip_before_action :require_authentication
  layout false

  before_action :require_local!
  before_action :set_email, only: [:show, :reply]

  # GET /dev/email
  def index
    require "robot_letter"
    @emails = RobotLetter.list_outbound(limit: 50)
  end

  # GET /dev/email/:id
  def show
    head :not_found and return unless @email

    if @email[:html].present?
      @email_html = sanitize_email_html(@email[:html])
    end
  end

  # POST /dev/email/:id/reply
  def reply
    head :not_found and return unless @email

    body = params[:body].presence || "Simulated reply from Resend Robot"
    RobotLetter.simulate_inbound(
      from: Array(@email[:to]).first,
      to:   Array(@email[:reply_to]).first,
      subject: "Re: #{@email[:subject]}",
      body: body
    )

    redirect_to dev_email_preview_path(@email[:id]), notice: "Reply simulated — check InboundEmailHandler logs"
  rescue => e
    redirect_to dev_email_preview_path(@email[:id]), alert: "Reply failed: #{e.message}"
  end

  # DELETE /dev/email/clear
  def clear
    require "robot_letter"
    RobotLetter.clear!
    redirect_to dev_email_index_path, notice: "Resend Robot mailbox cleared"
  end

  private

  def require_local!
    head :forbidden unless Rails.env.local?
  end

  def set_email
    require "robot_letter"
    @email = RobotLetter.find_outbound(params[:id])
  end

  # Sanitize email HTML for inline rendering, then retarget links to new tabs.
  # Preserves tables/styles (needed for email layout) but strips XSS vectors:
  # <script>, on* event handlers, javascript: URIs.
  def sanitize_email_html(html)
    doc = Nokogiri::HTML.fragment(html)
    doc.css("script").remove
    doc.traverse do |node|
      next unless node.element?
      node.attributes.each_key { |attr| node.remove_attribute(attr) if attr.start_with?("on") }
    end
    doc.css("[href^='javascript:'], [src^='javascript:']").each { |n| n.remove_attribute("href"); n.remove_attribute("src") }
    doc.css("a[href]").each do |a|
      a["target"] = "_blank"
      a["rel"] = "noopener noreferrer"
    end
    doc.to_html
  end
end

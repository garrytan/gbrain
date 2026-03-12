# frozen_string_literal: true

# Dev-only email UI — no auth required.
# Browse outbound emails, preview HTML, simulate replies through the real
# webhook pipeline. Route constraint ensures this never exists in production.
class DevEmailController < ApplicationController
  skip_before_action :require_authentication
  layout false

  before_action :require_local!
  before_action :set_email, only: [:show, :reply, :html_body]

  # GET /dev/email
  def index
    require "robot_letter"
    @emails = RobotLetter.list_outbound(limit: 50)
  end

  # GET /dev/email/:id
  def show
    head :not_found unless @email
  end

  # GET /dev/email/:id/html_body — raw HTML for iframe src (avoids srcdoc escaping)
  def html_body
    head :not_found and return unless @email

    html = @email[:html].presence || "<pre>#{ERB::Util.html_escape(@email[:text])}</pre>"
    html = retarget_links(html)
    render html: html.html_safe, layout: false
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

  # Add target="_top" to all links so they open in the parent window, not the iframe
  def retarget_links(html)
    doc = Nokogiri::HTML.fragment(html)
    doc.css("a[href]").each { |a| a["target"] = "_top" }
    doc.to_html
  end
end

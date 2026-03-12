# frozen_string_literal: true

class Admin::RobotLetterController < Admin::BaseController
  before_action :require_development!
  before_action :set_email, only: [:show, :reply]

  # GET /admin/robot_letter
  def index
    @emails = RobotLetter.list_outbound(limit: 50)
  end

  # GET /admin/robot_letter/:id
  def show
    head :not_found unless @email
  end

  # POST /admin/robot_letter/:id/reply
  def reply
    head :not_found and return unless @email

    body = params[:body].presence || "Simulated reply from Robot Letter"
    RobotLetter.simulate_inbound(
      from: Array(@email[:to]).first,
      to:   Array(@email[:reply_to]).first,
      subject: "Re: #{@email[:subject]}",
      body: body
    )

    redirect_to admin_robot_letter_path(@email[:id]), notice: "Reply simulated — check InboundEmailHandler logs"
  rescue => e
    redirect_to admin_robot_letter_path(@email[:id]), alert: "Reply failed: #{e.message}"
  end

  # DELETE /admin/robot_letter/clear
  def clear
    RobotLetter.clear!
    redirect_to admin_robot_letter_index_path, notice: "Robot Letter mailbox cleared"
  end

  private

  def set_email
    @email = RobotLetter.find_outbound(params[:id])
  end

  def require_development!
    head :forbidden unless Rails.env.local?
  end
end

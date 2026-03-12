# frozen_string_literal: true

# Dev-only email preview — no auth required.
# Used by OPEN_EMAILS=1 to pop open sent emails in the browser.
# Route constraint ensures this never exists in production.
class DevEmailController < ApplicationController
  skip_before_action :require_authentication
  layout false

  def show
    head :forbidden and return unless Rails.env.local?

    require "robot_letter"
    @email = RobotLetter.find_outbound(params[:id])
    head :not_found and return unless @email
  end
end

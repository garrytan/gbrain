class Dev::FlashController < ApplicationController
  before_action :enforce_dev_only
  skip_before_action :enforce_gate

  def index
  end

  def trigger
    case params[:type]
    when "notice"
      redirect_to flash_preview_path, notice: params[:message].presence || "Settings saved."
    when "alert"
      redirect_to flash_preview_path, alert: params[:message].presence || "Authentication failed. Please try again."
    end
  end

  private

  # Same gate-shape as Dev::SessionsController — `request.local?` is the
  # second physical wall on top of the routes-level env check.
  def enforce_dev_only
    return if DevToolbarHelper.enabled? && request.local?
    head :not_found
  end
end

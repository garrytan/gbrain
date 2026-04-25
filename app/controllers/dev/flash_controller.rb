class Dev::FlashController < ApplicationController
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
end

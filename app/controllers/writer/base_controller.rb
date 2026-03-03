class Writer::BaseController < ApplicationController
  before_action :require_contributing_writer
  layout "writer"

  private

  def require_contributing_writer
    unless current_user&.contributing_writer? || current_user&.admin?
      redirect_to root_path, alert: "Access denied"
    end
  end
end

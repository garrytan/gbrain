class ErrorsController < ApplicationController
  # Errors are reachable by anyone — gate/auth must not redirect a 404 away
  # from itself or the 404 page becomes invisible to logged-out visitors.
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  # set_current_outlet still runs (inherited), so Current.outlet is set from
  # request.host and the outlet's view_path is prepended. That means RA's host
  # will resolve `errors/not_found.html.erb` from
  # `app/outlets/root_access/views/` if a template exists there, otherwise
  # falls back to `app/views/errors/not_found.html.erb`. Same template +
  # layout pipeline as any other page on the outlet.
  def not_found
    respond_to do |format|
      format.html { render status: :not_found }
      format.json { render json: { error: "not_found" }, status: :not_found }
      format.any  { head :not_found }
    end
  end
end

class ErrorsController < ApplicationController
  # Errors are reachable by anyone — gate/auth must not redirect an error
  # page away from itself or the page becomes invisible to logged-out
  # visitors.
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  # set_current_outlet still runs (inherited), so Current.outlet is set
  # from request.host and the outlet's view_path is prepended. RA's host
  # resolves `errors/<name>.html.erb` from `app/outlets/root_access/views/`
  # if a template exists there, otherwise falls back to
  # `app/views/errors/<name>.html.erb`. Same template + layout pipeline as
  # any other page on the outlet.
  #
  # Reached via `config.exceptions_app = routes` (set in
  # config/application.rb) — Rails rewrites the request path to /404, /422,
  # /429, or /500 on the corresponding exception classes and dispatches a
  # sub-request through routes.
  def not_found            = render_error(:not_found)
  def unprocessable_entity = render_error(:unprocessable_entity)
  def too_many_requests    = render_error(:too_many_requests)
  def server_error         = render_error(:internal_server_error)

  private

  def render_error(status)
    respond_to do |format|
      format.html { render action_name, status: status }
      format.json { render json: { error: status.to_s }, status: status }
      format.any  { head status }
    end
  end
end

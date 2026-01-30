class ApplicationController < ActionController::Base
  include Authentication
  include InviteGate
  # Only allow modern browsers supporting webp images, web push, badges, import maps, CSS nesting, and CSS :has.
  allow_browser versions: :modern

  before_action :require_invite_or_login

  # Changes to the importmap will invalidate the etag for HTML responses
  stale_when_importmap_changes
end

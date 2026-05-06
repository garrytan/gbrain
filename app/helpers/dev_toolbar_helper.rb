module DevToolbarHelper
  # The dev toolbar exposes one-click admin login (`POST /dev/login` with
  # `role=admin&email=…`). Same blast radius as exposing a Rails console.
  # It must be impossible to reach from anywhere that isn't a real local
  # development machine.
  #
  # The contract is: `Rails.env.development?` AND the HTTP request must
  # originate from localhost. Both must be true; either alone is not
  # sufficient. There is no env-var override — that footgun is what
  # leaked the toolbar into staging in the first place.
  #
  # `enabled?` (class method) only checks the Rails env — used at boot
  # time (routes mount) where no request exists. Runtime checks (the
  # controller `before_action`, the view-side `dev_toolbar?` helper)
  # add `request.local?` on top.
  #
  # Layered with:
  #   - config/routes.rb (independent env check, mounts /dev/* only in dev)
  #   - Dev::SessionsController#enforce_dev_only (request.local? gate)
  def self.enabled?
    Rails.env.development?
  end

  # View-side helper. Used in layouts to decide whether to render the
  # toolbar UI. Adds the request-locality check so even a development
  # server reachable on a LAN address won't render the toolbar to
  # non-localhost clients.
  def dev_toolbar?
    DevToolbarHelper.enabled? && request&.local?
  end

  def dev_git_branch
    @@_dev_git_branch ||= `git rev-parse --abbrev-ref HEAD 2>/dev/null`.strip.presence || "unknown"
  end

  def dev_workspace_name
    @@_dev_workspace_name ||= Rails.root.basename.to_s
  end
end

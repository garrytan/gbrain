module DevToolbarHelper
  def self.enabled?
    Rails.env.development? || ENV["DEV_TOOLBAR"].present?
  end

  def dev_toolbar?
    DevToolbarHelper.enabled?
  end

  def dev_git_branch
    # Class-level cache — branch doesn't change while server is running
    @@_dev_git_branch ||= `git rev-parse --abbrev-ref HEAD 2>/dev/null`.strip.presence || "unknown"
  end

  def dev_workspace_name
    # Conductor workspaces: .../conductor/workspaces/<project>/<city-name>
    @@_dev_workspace_name ||= Rails.root.basename.to_s
  end
end

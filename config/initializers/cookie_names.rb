# Port-scoped cookie names for localhost development.
#
# HTTP cookies are not port-specific, so multiple Conductor workspaces
# on localhost share cookies and cause session conflicts. This module
# appends the port number to cookie names in non-production environments.
#
#   production/staging → :session_id, :invited
#   development/test   → :session_id_55060, :invited_55060
#
module CookieNames
  def self.session
    @session ||= scoped(:session_id)
  end

  def self.invited
    @invited ||= scoped(:invited)
  end

  def self.device_id
    @device_id ||= scoped(:_gl_did)
  end

  def self.admin
    @admin ||= scoped(:gl_admin)
  end

  def self.dev_port
    @dev_port ||= begin
      env_file = Rails.root.join(".env")
      if env_file.exist? && (match = env_file.read[/^PORT=(\d+)/, 1])
        match.to_i
      else
        3000
      end
    end
  end

  private

  def self.scoped(name)
    if Rails.env.production? || Rails.env.staging?
      name
    else
      :"#{name}_#{dev_port}"
    end
  end
end

module ChatTools
  class DeploymentStatusTool < BaseTool
    APPS = {
      "production" => "garryslist",
      "staging" => "garryslist-staging"
    }.freeze

    ACTIONS = %w[status releases machines].freeze

    def self.name
      "deployment_status"
    end

    def self.description
      "Check Fly.io deployment status for production and/or staging: machine status, recent releases, or machine details."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          app: { type: "string", description: "production, staging, or both (default: both)", enum: %w[production staging both] },
          action: { type: "string", description: "One of: status, releases, machines (default: status)", enum: ACTIONS }
        }
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      app_filter = (input["app"] || input[:app] || "both").to_s.strip
      action = (input["action"] || input[:action] || "status").to_s.strip

      apps = app_filter == "both" ? APPS : APPS.select { |k, _| k == app_filter }
      return "Error: Unknown app '#{app_filter}'. Use: production, staging, or both." if apps.empty?

      output = ""
      apps.each do |env, app_name|
        output << "## #{env.capitalize} (#{app_name})\n\n"
        output << run_flyctl(action, app_name)
        output << "\n"
      end
      output
    rescue Errno::ENOENT
      "Error: flyctl is not installed. Install it from https://fly.io/docs/hands-on/install-flyctl/"
    rescue => e
      Rails.logger.error("[DEPLOYMENT_STATUS] error=#{e.class}: #{e.message}")
      "Error checking deployment status: #{e.message}"
    end

    private

    def run_flyctl(action, app_name)
      cmd = case action
      when "status" then ["flyctl", "status", "--app", app_name]
      when "releases" then ["flyctl", "releases", "--app", app_name]
      when "machines" then ["flyctl", "machines", "list", "--app", app_name]
      end

      require "open3"
      stdout, stderr, status = Open3.capture3(*cmd)

      if status.success?
        "```\n#{stdout}\n```\n"
      else
        "Error running #{cmd.join(' ')}:\n```\n#{stderr.presence || stdout}\n```\n"
      end
    end
  end
end

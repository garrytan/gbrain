module ChatTools
  class ListInvestigationsTool < BaseTool
    def self.name
      "list_investigations"
    end

    def self.description
      "List available investigation templates — guided workflows for common investigation patterns like outlet analysis, user debugging, and delivery troubleshooting."
    end

    def self.input_schema
      { type: "object", properties: {} }
    end

    def call(_input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      dir = Rails.root.join("lib", "gl", "investigations")
      unless Dir.exist?(dir)
        return "No investigation templates found."
      end

      files = Dir.glob(dir.join("*.md")).sort
      return "No investigation templates found." if files.empty?

      output = "## Investigation Templates\n\n"
      files.each do |path|
        name = File.basename(path, ".md").tr("_", " ").capitalize
        # Read first non-empty line after title as description
        lines = File.readlines(path).map(&:strip).reject(&:empty?)
        description = lines.find { |l| !l.start_with?("#") } || "No description"

        output << "### #{name}\n"
        output << "#{description}\n\n"
      end
      output
    end
  end
end

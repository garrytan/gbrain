module ChatTools
  class CronStatusTool < BaseTool
    include CronScheduleHelper

    ACTIONS = %w[all failed overdue].freeze

    def self.name
      "cron_status"
    end

    def self.description
      "Check status of recurring cron jobs: all tasks with last run times, failed tasks, or overdue tasks that missed their window."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          action: { type: "string", description: "One of: #{ACTIONS.join(', ')} (default: all)", enum: ACTIONS },
          task_key: { type: "string", description: "Optional: filter to a specific task by key" }
        }
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      action = (input["action"] || input[:action] || "all").to_s.strip
      task_key_filter = (input["task_key"] || input[:task_key]).to_s.strip.presence

      statuses = load_task_statuses
      statuses = statuses.select { |t| t[:key] == task_key_filter || t[:cron_key] == task_key_filter } if task_key_filter

      case action
      when "all" then format_all(statuses)
      when "failed" then format_failed(statuses)
      when "overdue" then format_overdue(statuses)
      else
        "Error: Invalid action '#{action}'. Valid: #{ACTIONS.join(', ')}"
      end
    rescue => e
      Rails.logger.error("[CRON_STATUS] error=#{e.class}: #{e.message}")
      "Error checking cron status: #{e.message}"
    end

    private

    def format_all(statuses)
      return "No cron tasks configured." if statuses.empty?

      output = "## Cron Tasks (#{statuses.length})\n\n"
      output << "| Task | Status | Last Run | Duration | Next Run | Overdue |\n"
      output << "| --- | --- | --- | --- | --- | --- |\n"

      statuses.each do |t|
        last_run = t[:last_run]&.started_at&.strftime("%Y-%m-%d %H:%M") || "never"
        duration = t[:last_duration_ms] ? "#{t[:last_duration_ms]}ms" : "-"
        next_run = t[:next_run]&.strftime("%Y-%m-%d %H:%M") || "-"
        overdue = t[:overdue] ? "YES" : ""
        output << "| #{t[:key]} | #{t[:last_status] || '-'} | #{last_run} | #{duration} | #{next_run} | #{overdue} |\n"
      end
      output
    end

    def format_failed(statuses)
      failed = statuses.select { |t| t[:last_status] == "error" || t[:recent_failures]&.positive? }
      return "No failed cron tasks." if failed.empty?

      output = "## Failed Cron Tasks (#{failed.length})\n\n"
      failed.each do |t|
        output << "**#{t[:key]}**\n"
        output << "- Last status: #{t[:last_status]}\n"
        output << "- Recent failures: #{t[:recent_failures]}\n"
        output << "- Last error: #{t[:last_error]&.truncate(200) || 'none'}\n\n"
      end
      output
    end

    def format_overdue(statuses)
      overdue = statuses.select { |t| t[:overdue] }
      return "No overdue cron tasks." if overdue.empty?

      output = "## Overdue Cron Tasks (#{overdue.length})\n\n"
      overdue.each do |t|
        last_run = t[:last_run]&.started_at&.strftime("%Y-%m-%d %H:%M") || "never"
        next_run = t[:next_run]&.strftime("%Y-%m-%d %H:%M") || "unknown"
        output << "- **#{t[:key]}** — last ran #{last_run}, expected by #{next_run}\n"
      end
      output
    end
  end
end

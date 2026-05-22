class Api::ToolsController < Api::BaseController
  # Write tools allowed over the API — subset of ToolRunner::WRITE_TOOLS.
  # Member-facing write tools (set_address, set_user_name, etc.) are blocked
  # because they'd modify the admin user record, not a member's.
  # ChangeSet apply/revert are NOT API-callable tools — they live only at
  # Api::ChangeSetsController (operator Confirm click). The brain may only
  # propose via propose_change_set_from_instruction.
  API_WRITE_TOOLS = %w[ingest_url propose_change_set_from_instruction].freeze

  def index
    # Index doesn't need an admin user — tool definitions are class-level metadata.
    registry = Gl::ToolRunner.new(user: nil, allow_writes: false)
    defns = registry.tool_definitions.map do |d|
      d.merge(write: Gl::ToolRunner::WRITE_TOOLS.include?(d[:name]))
    end
    render json: defns
  end

  def call
    tool_name = params[:tool]
    tool_class = runner.find_tool(tool_name)

    unless tool_class
      return render json: { status: "error", message: "Unknown tool: #{tool_name}" }, status: :not_found
    end

    resolved_name = tool_class.name
    if Gl::ToolRunner::WRITE_TOOLS.include?(resolved_name)
      unless params[:allow_writes].present? && params[:allow_writes].to_s == "true"
        return render json: { status: "error", message: "Write tool '#{resolved_name}' requires allow_writes=true" }, status: :forbidden
      end

      unless API_WRITE_TOOLS.include?(resolved_name)
        return render json: {
          status: "error",
          message: "Write tool '#{resolved_name}' is not available over the API (member-facing tool)"
        }, status: :forbidden
      end
    end

    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    result = runner.call(tool_name, input_params)
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round

    if result.nil?
      render json: { status: "error", message: "Tool execution failed", tool: tool_name }, status: :unprocessable_entity
    elsif result.start_with?("Error:")
      render json: { status: "error", message: result, tool: tool_name }, status: :unprocessable_entity
    else
      render json: { status: "ok", tool: tool_name, result: result, duration_ms: duration_ms }
    end
  rescue => e
    Rails.logger.error("[API_TOOLS] tool=#{tool_name} error=#{e.class}: #{e.message}")
    render json: { status: "error", message: "Internal error", tool: tool_name }, status: :internal_server_error
  end

  private

  def rate_limit_max
    120
  end

  def runner
    # Sanitize session_id to prevent path traversal (session logs write to tmp/gl_sessions/{id}.jsonl)
    safe_session_id = params[:session_id]&.gsub(/[^a-zA-Z0-9_\-]/, "")
    @runner ||= Gl::ToolRunner.new(
      user: resolve_admin_user,
      allow_writes: true, # Write gating handled by API_WRITE_TOOLS above
      session_id: safe_session_id.presence
    )
  end

  def resolve_admin_user
    if ENV["GL_ADMIN_EMAIL"].present?
      User.find_by!(email_address: ENV["GL_ADMIN_EMAIL"])
    else
      User.where(admin: true).order(:id).first!
    end
  end

  def input_params
    return {} unless params[:input].present?
    params[:input].to_unsafe_h
  end
end

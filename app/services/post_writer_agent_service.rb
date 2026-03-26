# Executes editorial edits on a post via a tool-calling agent loop.
#
# Instead of programmatic section parsing (brittle — see post 1340 incident),
# this service gives Opus read/write tools and lets it make changes by reading
# the content, finding what to change, and replacing it.
#
# Each call to execute_edit runs one independent tool loop with fresh message history.
# The job-level orchestration (snapshot, diff, notification) stays in PostWriterJob.
#
#   PostWriterAgentService.new(post, llm: opus_client).execute_edit(
#     editorial_notes: "Rewrite the intro to lead with the 2013 story",
#     research_context: "Current stats: 44,252 stars..."
#   )
#
class PostWriterAgentService
  include ToolCallingLoop

  def initialize(post, llm:)
    @post = post
    @llm = llm
  end

  def execute_edit(editorial_notes:, research_context: nil)
    @editorial_notes = editorial_notes
    @research_context = research_context

    body_before = @post.structured_content&.dig("body") || ""

    # Transaction wraps the tool loop so failed edits (body unchanged) roll back
    # all intermediate writes (title, subtitle, etc.). This holds a DB connection
    # for the loop duration (potentially 30-120s with LLM calls). Acceptable because:
    # - PostWriterJob has limits_concurrency to: 1 per post (no parallel editing jobs)
    # - These are low-frequency background jobs, not request-path code
    # - Manual rollback (capture/revert) is more complex and error-prone
    Post.transaction do
      messages = [{ role: :user, content: build_user_prompt }]
      result = run_tool_loop(messages)
      @post.reload
      body_after = @post.structured_content&.dig("body") || ""

      if body_before == body_after
        raise "Agent completed without making any changes to the post body"
      end

      result
    end
  end

  # --- ToolCallingLoop interface ---

  def tool_classes
    [
      PostWriterExecutionTools::ReadDraftTool,
      PostWriterExecutionTools::ReplaceTextTool,
      PostWriterExecutionTools::WriteFieldTool,
      PostWriterExecutionTools::WriteBodyTool
    ]
  end

  def loop_system_prompt
    <<~PROMPT
      You are an expert editor revising a Garry's List blog post. Your job is to execute
      the editorial changes described below precisely and completely.

      ## Workflow
      1. Call read_draft to see the current content
      2. Make the requested changes using replace_text (for surgical edits) or write_body (for broad rewrites)
      3. Use write_field to update title, subtitle, or tldr if needed
      4. When done, respond with a brief summary of what you changed

      ## Rules
      - Use replace_text for targeted section edits — find the exact text, replace it
      - Use write_body only for broad rewrites spanning multiple sections
      - Preserve all content you're not explicitly asked to change
      - Preserve all existing source citations and links
      - Match the voice and rhythm of surrounding content
      - After making changes, you may call read_draft again to verify
    PROMPT
  end

  def loop_llm_client = @llm
  def loop_user = nil
  def loop_max_iterations = 10
  def loop_max_tokens = 16_384

  def loop_thinking_config
    { type: "enabled", budget_tokens: 8192 }
  end

  def build_tool_instance(tool_class)
    tool_class.new(post: @post)
  end

  private

  def build_user_prompt
    prompt = "## Editorial Notes\n#{@editorial_notes}"
    prompt += "\n\n## Research Context\n#{@research_context}" if @research_context.present?
    prompt
  end
end

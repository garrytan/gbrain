module PostWriterTools
  class RunFactCheckTool < BaseTool
    attr_writer :on_progress

    def self.terminal? = true
    def self.name = "run_fact_check"

    def self.description
      "Run a comprehensive fact check on the current post. Extracts claims, searches for evidence, " \
      "and judges each claim's accuracy. Takes 1-2 minutes. After completion, use review_fact_check_item " \
      "to walk through each issue one at a time with the admin."
    end

    def self.input_schema
      { type: "object", properties: {}, required: [] }
    end

    def call(_input)
      body = post.structured_content&.dig("body")
      return "This post has no body content to fact-check." unless body.present?

      existing_urls = (post.structured_content&.dig("sources") || []).filter_map { |s| s["url"] }

      progress("Extracting claims from post...")

      result = FactCheckService.new(
        body: body,
        mode: :editor,
        existing_urls: existing_urls,
        post: post,
        on_progress: method(:progress)
      ).check

      items = result["items"] || []

      # Store results on the post with pending_review status (same shape as FactCheckJob)
      post.structured_content ||= {}
      post.structured_content["fact_check"] = result.merge("status" => "pending_review")
      post.save!

      # Store items in working_draft for the review tool
      if conversation
        draft = conversation.working_draft || {}
        draft["fact_check_items"] = items
        draft["fact_check_review"] = { "current_index" => 0, "decisions" => {}, "notes" => {} }
        conversation.update!(working_draft: draft)
      end

      # Build summary
      red_count = items.count { |i| i["severity"] == "red" }
      yellow_count = items.count { |i| i["severity"] == "yellow" }
      green_count = items.count { |i| i["severity"] == "green" }
      duration = result["duration_seconds"]&.round(1)

      summary = "## Fact Check Complete\n\n"
      summary += "**#{items.size} claims analyzed** in #{duration}s\n\n"
      summary += "- 🔴 **#{red_count}** issues requiring attention\n" if red_count > 0
      summary += "- ⚠️ **#{yellow_count}** items to review\n" if yellow_count > 0
      summary += "- ✅ **#{green_count}** claims verified\n" if green_count > 0

      if red_count + yellow_count > 0
        summary += "\nUse `review_fact_check_item` with action `next` to walk through each issue."
      else
        summary += "\nNo issues found — all claims verified."
      end

      summary
    rescue => e
      "Fact-check failed: #{e.message}"
    end

    private

    def progress(message)
      @on_progress&.call(message)
    end
  end
end

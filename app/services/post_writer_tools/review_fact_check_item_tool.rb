module PostWriterTools
  class ReviewFactCheckItemTool < BaseTool
    def self.name = "review_fact_check_item"

    def self.description
      "Walk through fact-check issues one at a time. Actions:\n" \
      "- 'next': Show the next unreviewed item\n" \
      "- 'accept': Accept the correction for the current item and show next\n" \
      "- 'ignore': Skip the current item and show next\n" \
      "- 'accept_all': Accept all remaining unreviewed items\n" \
      "- 'summary': Show a summary of all decisions made"
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: %w[next accept ignore accept_all summary],
            description: "The review action to take"
          },
          item_id: {
            type: "string",
            description: "The item ID to accept/ignore (required for accept/ignore)"
          }
        },
        required: ["action"]
      }
    end

    def call(input)
      input = input.with_indifferent_access
      action = input[:action]

      items = conversation&.working_draft&.dig("fact_check_items")
      return "No fact-check results found. Run a fact check first with run_fact_check." unless items.present?

      review = conversation.working_draft["fact_check_review"] || { "current_index" => 0, "decisions" => {}, "notes" => {} }
      decisions = review["decisions"] || {}

      case action
      when "next"
        next_unreviewed_item(items, decisions, review)
      when "accept"
        record_decision(input[:item_id], "accepted", items, decisions, review)
      when "ignore"
        record_decision(input[:item_id], "skipped", items, decisions, review)
      when "accept_all"
        accept_all_remaining(items, decisions, review)
      when "summary"
        build_summary(items, decisions)
      else
        "Unknown action: #{action}. Use next, accept, ignore, accept_all, or summary."
      end
    end

    private

    def reviewable_items(items)
      items.select { |i| i["severity"].in?(%w[red yellow]) }
    end

    def next_unreviewed_item(items, decisions, review)
      pending = reviewable_items(items).reject { |i| decisions.key?(i["id"]) }

      if pending.empty?
        save_review(review, decisions)
        total = reviewable_items(items).size
        accepted = decisions.count { |_, v| v == "accepted" }
        ignored = decisions.count { |_, v| v == "skipped" }
        return "All #{total} items reviewed (#{accepted} accepted, #{ignored} ignored). " \
               "Create an edit plan with `apply_fact_check` to apply the accepted corrections."
      end

      item = pending.first
      reviewed = decisions.size
      total = reviewable_items(items).size

      format_item(item, reviewed + 1, total)
    end

    def record_decision(item_id, decision, items, decisions, review)
      return "Please provide an item_id to #{decision == 'accepted' ? 'accept' : 'ignore'}." unless item_id.present?

      item = items.find { |i| i["id"] == item_id }
      return "Item '#{item_id}' not found." unless item

      decisions[item_id] = decision
      save_review(review, decisions)

      # Show next item
      next_unreviewed_item(items, decisions, review)
    end

    def accept_all_remaining(items, decisions, review)
      pending = reviewable_items(items).reject { |i| decisions.key?(i["id"]) }
      pending.each { |i| decisions[i["id"]] = "accepted" }
      save_review(review, decisions)

      "Accepted #{pending.size} remaining items. #{build_summary(items, decisions)}"
    end

    def build_summary(items, decisions)
      total = reviewable_items(items).size
      accepted = decisions.count { |_, v| v == "accepted" }
      ignored = decisions.count { |_, v| v == "skipped" }
      pending = total - accepted - ignored

      summary = "## Fact-Check Review Summary\n\n"
      summary += "- **#{accepted}** corrections accepted\n"
      summary += "- **#{ignored}** items ignored\n"
      summary += "- **#{pending}** items pending\n" if pending > 0
      summary += "\nReady to apply #{accepted} corrections." if pending == 0 && accepted > 0
      summary
    end

    def format_item(item, number, total)
      severity = case item["severity"]
      when "red" then "🔴 High"
      when "yellow" then "⚠️ Medium"
      else "ℹ️ Low"
      end

      output = "### Item #{number} of #{total} (#{item['id']})\n\n"
      output += "**Claim:** #{item['claim_text']}\n\n"

      if item["current_text"].present? && item["proposed_text"].present?
        output += "**Current text:** #{item['current_text']}\n"
        output += "**Suggested fix:** #{item['proposed_text']}\n\n"
      end

      output += "**Evidence:** #{item['analysis']}\n" if item["analysis"].present?

      if item["source_url"].present?
        output += "**Source:** [#{item['source_title'] || 'Link'}](#{item['source_url']})\n"
      end

      output += "**Severity:** #{severity} — #{item['category']&.humanize}\n"
      output += "**Confidence:** #{(item['confidence'].to_f * 100).round}%\n\n"
      output += "Accept this correction, ignore it, or ask me about it?"
      output
    end

    def save_review(review, decisions)
      review["decisions"] = decisions
      draft = conversation.working_draft || {}
      draft["fact_check_review"] = review
      conversation.update!(working_draft: draft)
    end
  end
end

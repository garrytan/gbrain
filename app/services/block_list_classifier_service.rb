class BlockListClassifierService
  include LlmResponseParser

  BATCH_SIZE = 50

  TOOL_DEFINITION = {
    name: "classify_accounts",
    description: "Classify blocked X accounts into categories based on their profile and activity",
    input_schema: {
      type: "object",
      properties: {
        classifications: {
          type: "array",
          items: {
            type: "object",
            properties: {
              index: { type: "integer", description: "The 1-based index of the account in the input list" },
              tag: { type: "string", enum: BlockedAccount::TAGS },
              reasoning: { type: "string", description: "1-2 sentence explanation of why this tag was chosen" }
            },
            required: %w[index tag reasoning]
          }
        }
      },
      required: ["classifications"]
    }
  }.freeze

  attr_reader :classified_count, :skipped_count, :error_count

  def initialize(verbose: false)
    @verbose = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    @classified_count = 0
    @skipped_count = 0
    @error_count = 0
  end

  def classify_pending
    scope = BlockedAccount.unclassified.where("tag_source IS NULL OR tag_source != 'admin'")
    total = scope.count
    return { classified: 0, skipped: 0, errors: 0, total: 0 } if total == 0

    log "Classifying #{total} accounts in batches of #{BATCH_SIZE}..."

    scope.find_in_batches(batch_size: BATCH_SIZE) do |batch|
      classify_batch(batch)

      write_progress(total)
      log "  Progress: #{@classified_count}/#{total} classified" if @verbose
    end

    clear_progress
    log "Done: #{@classified_count} classified, #{@skipped_count} skipped, #{@error_count} errors"

    { classified: @classified_count, skipped: @skipped_count, errors: @error_count, total: total }
  end

  private

  def classify_batch(batch)
    accounts_text = batch.each_with_index.map do |ba, i|
      parts = ["[#{i + 1}] @#{ba.username || ba.x_user_id}"]
      parts << "Name: #{ba.display_name}" if ba.display_name.present?
      parts << "Bio: #{ba.bio}" if ba.bio.present?
      parts << "Followers: #{ba.followers_count}"
      parts << "Summary: #{ba.diarized_summary}" if ba.diarized_summary.present?
      parts.join(" | ")
    end.join("\n")

    response = @llm.chat(
      system: system_prompt,
      messages: [{
        role: :user,
        content: "Classify these #{batch.size} blocked accounts:\n\n#{accounts_text}"
      }],
      tools: [TOOL_DEFINITION],
      tool_choice: { type: "tool", name: "classify_accounts" }
    )

    results = extract_classifications(response)
    apply_classifications(batch, results)
  rescue => e
    @error_count += batch.size
    Rails.logger.error("[BlockListClassifierService] Batch error: #{e.message}")
    Sentry.capture_exception(e, extra: { batch_size: batch.size })
  end

  def extract_classifications(response)
    tool_use = response[:tool_use]
    return {} unless tool_use.present?

    input = tool_use.first&.dig(:input) || tool_use.first&.dig("input")
    classifications = input&.dig("classifications") || input&.dig(:classifications) || []

    classifications.index_by { |c| (c["index"] || c[:index]).to_i }
  end

  def apply_classifications(batch, results)
    batch.each_with_index do |ba, i|
      result = results[i + 1]

      unless result
        @skipped_count += 1
        next
      end

      tag = result["tag"] || result[:tag]
      reasoning = result["reasoning"] || result[:reasoning]

      unless BlockedAccount::TAGS.include?(tag)
        @skipped_count += 1
        next
      end

      ba.update!(
        tags: [tag],
        tag_source: "llm",
        classification_reasoning: reasoning,
        classified_at: Time.current
      )
      @classified_count += 1
    end
  end

  def system_prompt
    <<~PROMPT
      You are classifying X/Twitter accounts that have been blocked by @garrytan, founder of Garry's List, a civic engagement platform for the Bay Area and California.

      Classify each account into ONE of these categories:
      - political_opposition: Politicians, activists, or commentators who oppose Garry's political positions
      - troll: Accounts that primarily harass, provoke, or engage in bad-faith arguments
      - spam_bot: Automated accounts, spam, crypto scams, or fake accounts
      - hostile_media: Journalists or media outlets that are hostile or adversarial
      - personal_harassment: Accounts that target Garry or his associates with personal attacks
      - uncategorized: Doesn't clearly fit any other category

      Use the classify_accounts tool to return your classifications. Each account has a 1-based index number in brackets.
    PROMPT
  end

  def write_progress(total)
    Rails.cache.write("block_list_classify_progress", {
      classified: @classified_count,
      total: total,
      started_at: Time.current
    }, expires_in: 1.hour)
  end

  def clear_progress
    Rails.cache.delete("block_list_classify_progress")
  end

  def log(msg)
    puts msg if @verbose
    Rails.logger.info("[BlockListClassifierService] #{msg}")
  end
end

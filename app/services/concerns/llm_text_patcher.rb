# LLM-assisted text patching for fact-check items that SafeTextPatcher can't handle.
#
# Fires as Phase 2 in FactCheckApplyService, after SafeTextPatcher (Phase 1):
# - Advisory items (type="advisory") that admin accepted (no current_text/proposed_text)
# - Actionable items where SafeTextPatcher failed (body drift, duplicates)
#
# Flow: extract_paragraph → generate_edit (Sonnet) → splice back into body.
# Uses paragraph-scoped editing to minimize hallucination blast radius.
#
# Safety guards:
#   - MAX_PARAGRAPH_CHARS: Rejects paragraphs >3000 chars (prevents entire-body-as-paragraph)
#   - Shrinkage guard: Rejects edits that shrink paragraph >50% (catches LLM truncation)
#
# Return hash always includes observability metadata:
#   :patched_body, :applied, :error, :paragraph_length, :edited_length
#
module LlmTextPatcher
  module_function

  # Reject paragraphs larger than this — likely the entire body due to missing \n\n boundaries.
  # 3000 chars ≈ 500 words. No legitimate single paragraph should be this long.
  MAX_PARAGRAPH_CHARS = 3000

  # Don't apply shrinkage guard to paragraphs shorter than this.
  # Short paragraphs can legitimately shrink (e.g., removing a clause).
  SHRINKAGE_MIN_PARAGRAPH = 200

  # Reject edits that shrink the paragraph below this ratio of the original.
  # Legitimate edits change a few words — they never halve the text.
  SHRINKAGE_RATIO = 0.5

  SYSTEM_PROMPT = <<~PROMPT.strip
    You are a precise text editor. Return ONLY the edited paragraph with the minimal change applied. Do not rewrite or rephrase anything else. Preserve all formatting, markdown links, and whitespace exactly as-is except for the specific edit. If the instruction cannot be applied or is unclear, return the paragraph unchanged.
  PROMPT

  def apply_llm_patch(body, item)
    body = body.gsub("\r\n", "\n")
    item_id = item["id"]
    Rails.logger.info "[LlmTextPatcher] Starting patch for item #{item_id}"

    paragraph, start_idx, end_idx = extract_paragraph(body, item)
    unless paragraph
      Rails.logger.warn "[LlmTextPatcher] Could not extract paragraph for item #{item_id}"
      return { patched_body: body, applied: false, error: "Could not locate paragraph in body",
               paragraph_length: nil, edited_length: nil }
    end

    Rails.logger.info "[LlmTextPatcher] Extracted paragraph (#{paragraph.size} chars) for item #{item_id}"

    instruction = build_instruction(item)
    edited = generate_edit(paragraph, instruction)

    unless edited
      Rails.logger.warn "[LlmTextPatcher] LLM returned no edit for item #{item_id}"
      return { patched_body: body, applied: false, error: "LLM edit could not be applied",
               paragraph_length: paragraph.size, edited_length: nil }
    end

    if edited.strip == paragraph.strip
      Rails.logger.info "[LlmTextPatcher] LLM returned unchanged paragraph for item #{item_id}"
      return { patched_body: body, applied: false, error: "LLM returned paragraph unchanged",
               paragraph_length: paragraph.size, edited_length: edited.size }
    end

    # Shrinkage guard: reject if LLM dramatically shortened the paragraph (truncation signal)
    if paragraph.size >= SHRINKAGE_MIN_PARAGRAPH && edited.size < (paragraph.size * SHRINKAGE_RATIO)
      ratio = (edited.size.to_f / paragraph.size).round(3)
      Rails.logger.warn "[LlmTextPatcher] Edit would shrink paragraph by >50% (#{edited.size}/#{paragraph.size} chars, ratio=#{ratio}) — rejecting"
      return { patched_body: body, applied: false,
               error: "LLM edit would shrink paragraph by >50% (#{edited.size}/#{paragraph.size} chars)",
               paragraph_length: paragraph.size, edited_length: edited.size }
    end

    patched_body = body[0...start_idx] + edited + body[end_idx..]
    Rails.logger.info "[LlmTextPatcher] Successfully patched item #{item_id} (#{paragraph.size} → #{edited.size} chars)"
    { patched_body: patched_body, applied: true, error: nil,
      paragraph_length: paragraph.size, edited_length: edited.size }
  end

  def extract_paragraph(body, item)
    # Strategy 1: Find context_sentence in body, then expand to paragraph boundaries
    context = item["context_sentence"]
    if context.present?
      idx = body.index(context)
      if idx
        return expand_to_paragraph(body, idx, idx + context.length)
      end
    end

    # Strategy 2: Use stored offset position
    offset = item.dig("position", "offset")
    if offset.is_a?(Integer) && offset >= 0 && offset < body.length
      # Use offset as anchor point, expand to paragraph
      anchor_end = [offset + (context&.length || 100), body.length].min
      return expand_to_paragraph(body, offset, anchor_end)
    end

    nil
  end

  def expand_to_paragraph(body, match_start, match_end)
    # Walk backward to find paragraph start (double newline or start of string)
    para_start = match_start
    while para_start > 0
      if body[para_start - 1] == "\n" && para_start >= 2 && body[para_start - 2] == "\n"
        break
      end
      para_start -= 1
    end

    # Walk forward to find paragraph end (double newline or end of string)
    para_end = match_end
    while para_end < body.length
      if body[para_end] == "\n" && para_end + 1 < body.length && body[para_end + 1] == "\n"
        break
      end
      para_end += 1
    end

    paragraph = body[para_start...para_end]

    # Size cap: reject if "paragraph" is suspiciously large (likely entire body)
    if paragraph.length > MAX_PARAGRAPH_CHARS
      Rails.logger.warn "[LlmTextPatcher] Paragraph too large (#{paragraph.length} chars > #{MAX_PARAGRAPH_CHARS} cap) — likely missing \\n\\n boundaries"
      return nil
    end

    [paragraph, para_start, para_end]
  end

  def generate_edit(paragraph, instruction)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [
        { role: "user", content: "Paragraph:\n#{paragraph}\n\nInstruction:\n#{instruction}" }
      ],
      max_tokens: 2048
    )
    content = response[:content]&.strip
    return nil if content.blank?
    content
  rescue => e
    Rails.logger.error "[LlmTextPatcher] generate_edit failed: #{e.class}: #{e.message}"
    nil
  end

  def build_instruction(item)
    parts = []

    if item["current_text"].present? && item["proposed_text"].present?
      parts << "Replace \"#{item["current_text"]}\" with \"#{item["proposed_text"]}\"."
    end

    parts << item["commentary"] if item["commentary"].present?

    if item["source_url"].present?
      source_ref = if item["source_title"].present?
        "[#{item["source_title"]}](#{item["source_url"]})"
      else
        item["source_url"]
      end
      parts << "Source to cite: #{source_ref}"
    end

    if item["current_text"].blank? && item["context_sentence"].present?
      parts << "The sentence to modify: \"#{item["context_sentence"]}\""
    end

    parts.join("\n")
  end
end

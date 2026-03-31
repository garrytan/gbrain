# frozen_string_literal: true

# Replaces the hardcoded QUESTION instruction in the email_digest WritingContext
# with a {{question}} template variable. This allows the question section to be
# suppressed when an action group CTA is present (they serve the same engagement
# purpose and shouldn't both appear).
class ReplaceHardcodedQuestionWithTemplateVar < ActiveRecord::Migration[8.1]
  QUESTION_BLOCK = /QUESTION \(optional\):.*?Skip it entirely if nothing connects naturally\.\n\n/m

  def up
    ctx = WritingContext.find_by(slug: "email_digest")
    return unless ctx

    updated = ctx.context_instructions.sub(QUESTION_BLOCK, "{{question}}")
    if updated == ctx.context_instructions
      Rails.logger.warn("[Migration] QUESTION block not found in email_digest WritingContext — pattern may have changed")
      return
    end
    ctx.update!(context_instructions: updated)
  end

  def down
    ctx = WritingContext.find_by(slug: "email_digest")
    return unless ctx

    question_text = <<~TEXT
      QUESTION (optional): Ask a question ONLY when something genuinely connects to
      what you know about this person. Keep questions SHORT. One sentence max.
      Skip it entirely if nothing connects naturally.

    TEXT

    updated = ctx.context_instructions.sub("{{question}}", question_text)
    ctx.update!(context_instructions: updated) if updated != ctx.context_instructions
  end
end

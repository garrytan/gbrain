# frozen_string_literal: true

# Adds {{action_group_cta}} template variable to the email_digest WritingContext.
# This is interpolated at prompt-build time with action group CTA instructions
# when the digest_action_group_cta feature flag is enabled.
class AddActionGroupCtaToWritingContext < ActiveRecord::Migration[8.1]
  def up
    ctx = WritingContext.find_by(slug: "email_digest")
    return unless ctx

    # Insert {{action_group_cta}} before the sign-off line
    updated = ctx.context_instructions.gsub(
      "{{subscriber_pitch}}SIGN-OFF:",
      "{{subscriber_pitch}}{{action_group_cta}}SIGN-OFF:"
    )

    ctx.update!(context_instructions: updated) if updated != ctx.context_instructions
  end

  def down
    ctx = WritingContext.find_by(slug: "email_digest")
    return unless ctx

    updated = ctx.context_instructions.gsub(
      "{{subscriber_pitch}}{{action_group_cta}}SIGN-OFF:",
      "{{subscriber_pitch}}SIGN-OFF:"
    )

    ctx.update!(context_instructions: updated) if updated != ctx.context_instructions
  end
end

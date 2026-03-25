class RemovePsFooterFromDigestWritingContext < ActiveRecord::Migration[8.1]
  def up
    wc = WritingContext.find_by(slug: "email_digest")
    return unless wc

    cleaned = wc.context_instructions
      .gsub(/\n\s*PS here's the link if you want to change how often I email you:.*$/, "")
      .gsub(/\n\s*PS here's the link to change how often I email you:.*$/, "")

    wc.update_column(:context_instructions, cleaned)
  end

  def down
    # No-op: the PS footer was redundant with the mailer layout footer
  end
end

# Namespace for Post Writer tools — read-only planning tools used by the
# Sonnet chat agent to understand a post and create edit plans.
module PostWriterTools
  VALID_EDIT_TYPES = %w[revise revise_section revise_full enhance_outline source_audit revise_research generate_body synthesize_versions apply_fact_check set_featured_image].freeze
end

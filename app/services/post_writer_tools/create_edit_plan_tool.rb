# Terminal tool: structures the agent's editorial notes into a machine-readable
# edit plan that PostWriterJob can execute.
#
# The agent calls this when done planning. The plan is validated and saved to
# conversation.working_draft for the execute_writer_plan controller to read.
#
# Plan schema:
#   {
#     strategy: "surgical_edit" | "quality_upgrade" | "research_then_edit" | "full_regen",
#     notes_summary: "One-line summary of all edits",
#     edits: [
#       { type: "revise_section", section_index: 0, section_header: "...",
#         editorial_notes: "...", research_context: "...", new_sources: [...] },
#       { type: "source_audit" },
#       { type: "enhance_outline", editorial_notes: "..." },
#       { type: "revise_full", editorial_notes: "..." }
#     ]
#   }
#
module PostWriterTools
  class CreateEditPlanTool < BaseTool
    VALID_STRATEGIES = %w[surgical_edit quality_upgrade research_then_edit full_regen].freeze

    def self.name = "create_edit_plan"

    def self.description
      "Submit the structured edit plan. Call this when you've finished discussing the post " \
      "and are ready to propose specific changes. The plan is shown to the admin in chat; " \
      "when they approve (e.g. \"do it\", \"go ahead\"), call execute_edit_plan to run it.\n\n" \
      "Each edit should have specific editorial notes — not vague direction, but precise " \
      "instructions the Opus writer can follow with full context."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          strategy: {
            type: "string",
            enum: VALID_STRATEGIES,
            description: "Overall editing strategy"
          },
          notes_summary: {
            type: "string",
            description: "One-line summary of all planned edits"
          },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: PostWriterTools::VALID_EDIT_TYPES,
                  description: "Edit type. Prefer 'revise' for all content edits — it uses a smart agent that reads the draft and makes targeted changes."
                },
                description: {
                  type: "string",
                  description: "Short description of this edit (for admin display)"
                },
                section_index: {
                  type: "integer",
                  description: "Section index (0-based, for revise_section)"
                },
                section_header: {
                  type: "string",
                  description: "Section header text (for display)"
                },
                editorial_notes: {
                  type: "string",
                  description: "Specific editorial direction for the writer"
                },
                research_context: {
                  type: "string",
                  description: "New research/facts to incorporate (from search results)"
                },
                new_sources: {
                  type: "array",
                  items: { type: "string" },
                  description: "New source URLs or quotes to incorporate"
                }
              },
              required: ["type"]
            },
            description: "Ordered list of edits to execute"
          }
        },
        required: ["strategy", "notes_summary", "edits"]
      }
    end

    def initialize(user:, post:, conversation: nil)
      super
    end

    def call(input)
      # Validate plan
      errors = validate_plan(input)
      return "Edit plan validation failed:\n#{errors.join("\n")}" if errors.any?

      # Build clean plan hash
      plan = {
        strategy: input["strategy"],
        notes_summary: input["notes_summary"],
        edits: input["edits"].map { |e| clean_edit(e) },
        post_id: post.id,
        voice_id: post.writing_voice_id,
        context_id: post.writing_context_id,
        created_at: Time.current.iso8601
      }

      # Save to conversation.working_draft under "edit_plan" namespace
      # MERGE, not overwrite — preserves fact_check_review and other state
      if @conversation
        draft = @conversation.working_draft || {}
        @conversation.update!(working_draft: draft.merge("edit_plan" => plan))
      end

      edit_summary = plan[:edits].map.with_index do |edit, i|
        case edit[:type]
        when "revise"
          "#{i + 1}. **Revise**: #{edit[:description] || edit[:editorial_notes]&.truncate(100)}"
        when "revise_section"
          "#{i + 1}. **Revise Section #{edit[:section_index]}** (#{edit[:section_header]}): #{edit[:editorial_notes]&.truncate(100)}"
        when "revise_full"
          "#{i + 1}. **Full Draft Revision**: #{edit[:editorial_notes]&.truncate(100)}"
        when "enhance_outline"
          "#{i + 1}. **Enhance Outline**: #{edit[:editorial_notes]&.truncate(100)}"
        when "source_audit"
          "#{i + 1}. **Source Audit**: Verify all links and citations"
        when "revise_research"
          "#{i + 1}. **Revise Research Briefing**: #{edit[:editorial_notes]&.truncate(100)}"
        when "generate_body"
          "#{i + 1}. **Generate Body**: #{edit[:editorial_notes]&.truncate(100)}"
        when "synthesize_versions"
          "#{i + 1}. **Synthesize Versions**: Compare all versions and produce the best synthesis"
        when "apply_fact_check"
          "#{i + 1}. **Apply Fact-Check Corrections**: Apply accepted corrections from review"
        when "set_featured_image"
          "#{i + 1}. **Set Featured Image**: Apply selected workshop image"
        end
      end.join("\n")

      <<~RESULT
        ## Edit Plan Created

        **Strategy:** #{plan[:strategy].humanize}
        **Summary:** #{plan[:notes_summary]}

        ### Edits (#{plan[:edits].length}):
        #{edit_summary}

        Ready to run this plan? Reply "do it" and I'll execute it.
      RESULT
    end

    private

    def validate_plan(input)
      errors = []

      unless VALID_STRATEGIES.include?(input["strategy"])
        errors << "Invalid strategy: #{input["strategy"]}. Must be one of: #{VALID_STRATEGIES.join(", ")}"
      end

      errors << "notes_summary is required" if input["notes_summary"].blank?
      errors << "edits must be a non-empty array" unless input["edits"].is_a?(Array) && input["edits"].any?

      body = post.structured_content&.dig("body") || ""
      body_sections = PostSectionParser.parse(body)
      body_section_count = body_sections.length

      # LLM sometimes sends edits as a JSON-encoded String instead of an Array.
      # Line 167 already queued the "must be a non-empty array" error; coerce so the
      # rest of validation doesn't NoMethodError on String#each_index.
      edits = input["edits"].is_a?(Array) ? input["edits"] : []

      # synthesize_versions must be first edit if present
      synth_indices = edits.each_index.select { |i| edits[i]["type"] == "synthesize_versions" }
      if synth_indices.any? && synth_indices.first != 0
        errors << "synthesize_versions must be the first edit (broad rewrite before surgical edits)"
      end

      # synthesize_versions requires at least 1 prior version
      if edits.any? { |e| e["type"] == "synthesize_versions" } && post.post_versions.count < 1
        errors << "synthesize_versions requires at least 1 prior version"
      end

      edits.each_with_index do |edit, i|
        unless PostWriterTools::VALID_EDIT_TYPES.include?(edit["type"])
          errors << "Edit #{i + 1}: invalid type '#{edit["type"]}'"
        end

        if edit["type"] == "revise_section"
          if edit["section_index"].nil?
            errors << "Edit #{i + 1}: revise_section requires section_index"
          elsif edit["section_index"].negative? || (body_section_count > 0 && edit["section_index"] >= body_section_count)
            errors << "Edit #{i + 1}: section_index #{edit["section_index"]} out of range (0-#{body_section_count - 1})"
          end
          errors << "Edit #{i + 1}: revise_section requires editorial_notes" if edit["editorial_notes"].blank?
        end

        if edit["type"] == "revise" && edit["editorial_notes"].blank?
          errors << "Edit #{i + 1}: revise requires editorial_notes"
        end

        if edit["type"] == "revise_full" && edit["editorial_notes"].blank?
          errors << "Edit #{i + 1}: revise_full requires editorial_notes"
        end

        if edit["type"] == "enhance_outline" && edit["editorial_notes"].blank?
          errors << "Edit #{i + 1}: enhance_outline requires editorial_notes"
        end

        if edit["type"] == "revise_research" && edit["editorial_notes"].blank?
          errors << "Edit #{i + 1}: revise_research requires editorial_notes"
        end
      end

      errors
    end

    def clean_edit(edit)
      cleaned = { type: edit["type"] }
      cleaned[:description] = edit["description"] if edit["description"]
      cleaned[:section_index] = edit["section_index"] if edit["section_index"]
      cleaned[:section_header] = edit["section_header"] if edit["section_header"]
      cleaned[:editorial_notes] = edit["editorial_notes"] if edit["editorial_notes"]
      cleaned[:research_context] = edit["research_context"] if edit["research_context"]
      cleaned[:new_sources] = edit["new_sources"] if edit["new_sources"]&.any?
      cleaned[:media_id] = edit["media_id"].to_i if edit["media_id"]
      # Store body hash for revise type edits — detect draft drift at execution time
      if edit["type"] == "revise"
        body = post.structured_content&.dig("body") || ""
        cleaned[:body_hash] = Digest::SHA256.hexdigest(body)
      end
      cleaned[:status] = "pending"
      cleaned
    end
  end
end

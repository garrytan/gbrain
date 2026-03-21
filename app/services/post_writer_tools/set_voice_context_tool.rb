module PostWriterTools
  class SetVoiceContextTool < BaseTool
    def self.name = "set_voice_context"

    def self.description
      "View or change the writing voice and context for this post's generation. " \
      "Call with no arguments to see current settings and available options. " \
      "Set voice_id and/or context_id to change them for this conversation."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          voice_id: {
            type: %w[integer null],
            description: "Writing voice ID to use. Set null to reset to default."
          },
          context_id: {
            type: %w[integer null],
            description: "Writing context ID to use. Set null to reset to default."
          }
        },
        required: []
      }
    end

    def call(input)
      has_voice = input.key?("voice_id") || input.key?(:voice_id)
      has_context = input.key?("context_id") || input.key?(:context_id)

      # No input — show current settings and available options
      return show_current_settings unless has_voice || has_context

      results = []
      metadata = conversation.metadata || {}

      if has_voice
        voice_id = input["voice_id"] || input[:voice_id]
        if voice_id.nil?
          metadata.delete("voice_override_id")
          results << "Voice reset to default."
        else
          voice = WritingVoice.active.find_by(id: voice_id)
          return "Voice ##{voice_id} not found or not active." unless voice
          metadata["voice_override_id"] = voice.id
          results << "Voice set to **#{voice.name}** (#{voice.user&.name || 'System'})."
        end
      end

      if has_context
        context_id = input["context_id"] || input[:context_id]
        if context_id.nil?
          metadata.delete("context_override_id")
          results << "Context reset to default."
        else
          ctx = WritingContext.find_by(id: context_id)
          return "Context ##{context_id} not found." unless ctx
          metadata["context_override_id"] = ctx.id
          results << "Context set to **#{ctx.name}**."
        end
      end

      conversation.update!(metadata: metadata)
      results.join(" ")
    end

    private

    def show_current_settings
      lines = []

      # Current settings
      voice_id = conversation.metadata&.dig("voice_override_id") || post.writing_voice_id
      context_id = conversation.metadata&.dig("context_override_id") || post.writing_context_id

      current_voice = WritingVoice.find_by(id: voice_id) if voice_id
      current_context = WritingContext.find_by(id: context_id) if context_id

      lines << "**Current Settings:**"
      lines << "- Voice: #{current_voice ? "#{current_voice.name} (#{current_voice.user&.name || 'System'})" : 'Default'}"
      lines << "- Context: #{current_context ? current_context.name : 'Auto (from discovery)'}"
      lines << ""

      # Available voices
      voices = WritingVoice.active.includes(:user).order(:name)
      if voices.any?
        lines << "**Available Voices:**"
        voices.each do |v|
          primary = v.is_primary ? " ★" : ""
          selected = v.id == voice_id ? " ← current" : ""
          lines << "- `#{v.id}` #{v.name} (#{v.user&.name || 'System'})#{primary}#{selected}"
        end
        lines << ""
      end

      # Available contexts
      contexts = WritingContext.for_user(post.author).ordered
      if contexts.any?
        lines << "**Available Contexts:**"
        contexts.each do |c|
          global = c.is_global ? " (global)" : ""
          selected = c.id == context_id ? " ← current" : ""
          lines << "- `#{c.id}` #{c.name}#{global}#{selected}"
        end
      end

      lines.join("\n")
    end
  end
end

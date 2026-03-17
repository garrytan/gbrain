module PostWriterTools
  class ViewOutlineTool < BaseTool
    def self.name = "view_outline"

    def self.description
      "View the post's outline — article type, section structure, themes, and key points. " \
      "Use this to understand the editorial reasoning behind the draft."
    end

    def self.input_schema
      { type: "object", properties: {}, required: [] }
    end

    def call(_input)
      outline = post.outline&.deep_symbolize_keys
      return "No outline available for this post." unless outline

      sections_text = (outline[:sections] || []).map.with_index do |s, i|
        points = (s[:key_points] || []).map { |p| "     · #{p}" }.join("\n")
        evidence = (s[:evidence_notes] || []).map { |e| "     📎 #{e}" }.join("\n")
        header = s[:header] || s[:theme] || "Section #{i}"

        text = "  [#{i}] #{header}"
        text += "\n     Theme: #{s[:theme]}" if s[:theme] && s[:theme] != header
        text += "\n#{points}" if points.present?
        text += "\n#{evidence}" if evidence.present?
        text
      end.join("\n\n")

      <<~RESULT
        Article type: #{outline[:article_type]}
        Hook: #{outline[:hook]}
        Closing: #{outline[:closing]}
        Sections (#{outline[:sections]&.length || 0}):

        #{sections_text}
      RESULT
    end
  end
end

# Parses a markdown body into sections by ## and ### headers.
#
# Used by both CreateEditPlanTool (validation) and PostWriterJob (execution)
# to ensure section indexing is consistent between plan creation and execution.
#
#   PostSectionParser.parse("## Intro\nText\n\n### Sub\nMore\n\n## End\nFinal")
#   # => [
#   #   { header: "Intro", content: "## Intro\nText\n\n", header_level: 2 },
#   #   { header: "Sub",   content: "### Sub\nMore\n\n", header_level: 3 },
#   #   { header: "End",   content: "## End\nFinal",     header_level: 2 }
#   # ]
#
module PostSectionParser
  # Parse body into sections split on ## or ### headers.
  # Returns [{header:, content:, header_level:}]
  def self.parse(body)
    return [] if body.blank?

    sections = []
    current_header = nil
    current_level = nil
    current_lines = []

    body.lines.each do |line|
      match = line.match(/^(\#{2,3})\s+(.+)/)
      if match
        # Save previous section
        if current_header || current_lines.any?
          sections << { header: current_header, content: current_lines.join, header_level: current_level }
        end
        current_level = match[1].length
        current_header = match[2].strip
        current_lines = [line]
      else
        current_lines << line
      end
    end

    # Last section
    if current_lines.any?
      sections << { header: current_header, content: current_lines.join, header_level: current_level }
    end

    sections
  end
end

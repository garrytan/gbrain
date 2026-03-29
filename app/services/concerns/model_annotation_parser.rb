# Parses structured == Data Documentation == annotations from Ruby model files.
#
# Annotation format:
#   # == Data Documentation ==
#   # Description text here.
#   #
#   # == Status Lifecycle ==        (or == Status Lifecycle: column_name ==)
#   # draft → applied → approved
#   #
#   # == Key Columns ==
#   # column_name: description
#   #
#   # == Quirks ==
#   # - quirk description
#   #
#   # == Non-Standard FKs ==
#   # approved_by_id → User (explanation)
#   #
#   # == JSONB Schemas ==
#   # column_name: {key: Type, key: Type}
#
# Used by:
#   - SchemaScaffoldGenerator (generates docs/schema/*.md)
#   - ReadModelSchemaTool (outputs annotations in bin/gl schema)
module ModelAnnotationParser
  extend self

  # Section marker pattern: # == Section Name == or # == Section Name: qualifier ==
  SECTION_MARKER = /^  \s*#\s*==\s*(.+?)\s*==\s*$/

  # All recognized section names (case-insensitive match)
  KNOWN_SECTIONS = %w[
    data\ documentation
    status\ lifecycle
    key\ columns
    quirks
    non-standard\ fks
    jsonb\ schemas
  ].freeze

  ParsedAnnotation = Struct.new(
    :description,        # String — from == Data Documentation ==
    :status_lifecycles,  # Hash<String, String> — name → ASCII diagram (supports multiple)
    :key_columns,        # Hash<String, String> — column_name → description
    :quirks,             # Array<String>
    :non_standard_fks,   # Array<String>
    :jsonb_schemas,      # Hash<String, String> — column_name → schema description
    :raw_sections,       # Hash<String, String> — all sections by full header name
    keyword_init: true
  )

  # Parse annotations from a model file path or content string.
  # Returns a ParsedAnnotation, or nil if no annotations found.
  def parse(source)
    content = source.is_a?(Pathname) || (source.is_a?(String) && File.exist?(source)) ? File.read(source) : source
    return nil unless content&.include?("== Data Documentation ==")

    sections = extract_sections(content)
    return nil if sections.empty?

    ParsedAnnotation.new(
      description: parse_description(sections),
      status_lifecycles: parse_status_lifecycles(sections),
      key_columns: parse_key_columns(sections),
      quirks: parse_quirks(sections),
      non_standard_fks: parse_list_section(sections, "Non-Standard FKs"),
      jsonb_schemas: parse_jsonb_schemas(sections),
      raw_sections: sections
    )
  end

  # Check if a file has any Data Documentation annotations.
  def annotated?(source)
    content = source.is_a?(String) && File.exist?(source) ? File.read(source) : source
    content&.include?("== Data Documentation ==") || false
  end

  private

  # Extract all == Section == blocks from the file content.
  # Returns a Hash where keys are full section header text and values are the body text.
  def extract_sections(content)
    lines = content.lines
    sections = {}
    current_section = nil
    current_body = []

    lines.each do |line|
      if line =~ SECTION_MARKER
        # Save previous section
        if current_section
          sections[current_section] = current_body.join.strip
        end
        current_section = $1.strip
        current_body = []
      elsif current_section
        # Only collect comment lines (# ...) as section body
        if line =~ /^\s*#(.*)$/
          current_body << $1.sub(/^ /, "") + "\n"
        elsif line =~ /^\s*$/ && current_section
          # Blank line inside comments — keep going
          next
        else
          # Non-comment line — end of annotation block
          sections[current_section] = current_body.join.strip
          current_section = nil
          current_body = []
        end
      end
    end

    # Save last section
    if current_section
      sections[current_section] = current_body.join.strip
    end

    sections
  end

  def parse_description(sections)
    sections["Data Documentation"]
  end

  # Supports multiple lifecycle sections:
  #   "Status Lifecycle" → default (keyed as "status")
  #   "Status Lifecycle: crawl_status" → keyed as "crawl_status"
  def parse_status_lifecycles(sections)
    lifecycles = {}
    sections.each do |header, body|
      if header == "Status Lifecycle"
        lifecycles["status"] = body
      elsif header =~ /^Status Lifecycle:\s*(.+)$/i
        lifecycles[$1.strip] = body
      end
    end
    lifecycles
  end

  # Parse "column_name: description" lines from Key Columns section.
  def parse_key_columns(sections)
    body = sections["Key Columns"]
    return {} unless body

    columns = {}
    current_col = nil
    current_desc = []

    body.each_line do |line|
      line = line.rstrip
      if line =~ /^(\w+):\s*(.*)$/
        # Save previous column
        columns[current_col] = current_desc.join(" ").strip if current_col
        current_col = $1
        current_desc = [$2]
      elsif current_col && line =~ /^\s+(.+)$/
        # Continuation line (indented)
        current_desc << $1
      end
    end

    # Save last column
    columns[current_col] = current_desc.join(" ").strip if current_col
    columns
  end

  # Parse "- quirk description" lines from Quirks section.
  def parse_quirks(sections)
    parse_list_section(sections, "Quirks")
  end

  def parse_list_section(sections, name)
    body = sections[name]
    return [] unless body

    body.each_line
      .map(&:strip)
      .reject(&:blank?)
      .map { |l| l.sub(/^-\s*/, "") }
  end

  # Parse JSONB schemas — same format as key_columns but from JSONB Schemas section.
  # Also extracts inline JSONB annotations from Key Columns (lines containing "JSONB").
  def parse_jsonb_schemas(sections)
    schemas = {}

    # From dedicated JSONB Schemas section
    if sections["JSONB Schemas"]
      sections["JSONB Schemas"].each_line do |line|
        if line =~ /^(\w+):\s*(.+)$/
          schemas[$1] = $2.strip
        end
      end
    end

    # From Key Columns — lines mentioning JSONB
    if sections["Key Columns"]
      sections["Key Columns"].each_line do |line|
        if line =~ /^(\w+):.*JSONB\s*(.+)$/i
          schemas[$1] ||= $2.strip
        end
      end
    end

    schemas
  end
end

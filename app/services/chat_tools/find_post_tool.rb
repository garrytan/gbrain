# frozen_string_literal: true

# MCP entry point for post operations.
# Searches posts by numeric ID, URL/slug, or title keyword.
# Returns post_id + metadata so the LLM can reference it in subsequent tool calls.
class ChatTools::FindPostTool < ChatTools::BaseTool
  def self.name = "find_post"
  def self.description = "Search for posts by ID, URL/slug, or title keyword. Returns post_id and metadata."

  def self.input_schema
    {
      type: "object",
      properties: {
        query: { type: "string", description: "Post ID (numeric), URL/slug, or title keyword to search for" },
        status: { type: "string", description: "Filter by status: draft, published, archived, all (default: all)", enum: %w[draft published archived all] },
        limit: { type: "integer", description: "Max results (default: 5, max: 20)" }
      },
      required: ["query"]
    }
  end

  def call(input)
    query = input["query"].to_s.strip
    status_filter = input["status"] || "all"
    limit = [input["limit"]&.to_i || 5, 20].min

    return "Error: query is required" if query.blank?

    posts = search_posts(query, status_filter, limit)

    if posts.empty?
      "No posts found matching '#{query}'."
    else
      format_results(posts, query)
    end
  end

  private

  def search_posts(query, status_filter, limit)
    scope = Post.all
    scope = scope.where(status: status_filter) unless status_filter == "all"

    # Try numeric ID first
    if query.match?(/\A\d+\z/)
      found = scope.where(id: query.to_i).limit(1).to_a
      return found if found.any?
    end

    # Try permaslug match (URL or bare slug)
    slug = query.gsub(%r{.*/([\w-]+)\z}, '\1')
    found = scope.joins(:permaslugs).where(permaslugs: { slug: slug }).limit(1).to_a
    return found if found.any?

    # Fuzzy title search
    scope.where("title ILIKE ?", "%#{sanitize_like(query)}%")
         .order(updated_at: :desc)
         .limit(limit)
         .to_a
  end

  def sanitize_like(str)
    str.gsub(/[%_\\]/) { |m| "\\#{m}" }
  end

  def format_results(posts, query)
    lines = ["## Posts matching '#{query}'\n"]
    posts.each do |post|
      word_count = post.structured_content&.dig("body")&.split&.length || 0
      lines << "- **#{post.title}** (ID: #{post.id})"
      lines << "  Status: #{post.status} | Words: #{word_count} | Updated: #{post.updated_at.strftime('%Y-%m-%d')}"
      primary_slug = post.primary_permaslug&.slug
      lines << "  Slug: #{primary_slug}" if primary_slug.present?
      lines << ""
    end
    lines << "_Use `post_id: #{posts.first.id}` in subsequent tool calls to work with#{posts.length == 1 ? ' this' : ' the first'} post._"
    lines.join("\n")
  end
end

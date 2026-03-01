# Legacy alias — delegates to PostCreationService.
# Kept for backward compatibility with existing callers that expect URL validation.
class PostFromUrlsService
  def initialize(prompt:, author:)
    @prompt = prompt.to_s.strip
    @author = author
  end

  def create!
    # Validate URLs are present (original contract)
    raise ArgumentError, "Prompt is required" if @prompt.blank?

    test_post = Post.new(user_prompt: @prompt)
    urls = test_post.extract_urls_from_instructions
    raise ArgumentError, "Prompt must contain at least one URL" if urls.empty?

    PostCreationService.new(prompt: @prompt, author: @author).create!
  end
end
